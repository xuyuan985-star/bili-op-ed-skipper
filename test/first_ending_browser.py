"""离线首播片尾实测。需要 Playwright Chromium 和支持 libvpx 的 FFmpeg。

    python -B test/first_ending_browser.py [解压的扩展目录]

每次在空白临时配置中只打开 P2。视频和进度条 JPEG 来自同一组灰格动画。
扩展实际解析元数据和图集、判断片尾并控制播放器，不访问网络或用户配置。
"""
import argparse
import base64
from pathlib import Path
import random
import subprocess
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright

from fingerprint_browser import BVID, ROOT, offline, play, snapshot


DURATION = 1647
START = 1555
CIDS = [101, 102, 103]


def encode(frames, *options):
    """每秒一幅 10×8 的灰格图，用最邻近放大到预览帧尺寸。"""
    result = subprocess.run([
        'ffmpeg', '-v', 'error', '-nostdin', '-f', 'rawvideo', '-pix_fmt', 'gray',
        '-s', '10x8', '-r', '1', '-i', 'pipe:0', '-an', '-threads', '1', *options,
    ], input=b''.join(frames), capture_output=True, check=True, timeout=60)
    return result.stdout


def fixture(folder, extra):
    # 52 P 样例的图集布局。每五秒一格，最后一张仅有三个完整行。
    sheets = {}
    video = folder / 'P2.webm'
    for cid in CIDS:
        def frame(t):
            shared = t >= START and not (cid == 102 and t >= DURATION - extra)
            rng = random.Random(t if shared else cid * 10000 + t)
            return bytes(rng.randrange(24, 232) for _ in range(80))

        jpg = encode((frame(t) for t in range(1500, DURATION, 5)),
                     '-vf', 'scale=80:48:flags=neighbor,tile=10x3', '-frames:v', '1',
                     '-c:v', 'mjpeg', '-q:v', '2', '-f', 'image2pipe', 'pipe:1')
        assert jpg.startswith(b'\xff\xd8') and jpg.endswith(b'\xff\xd9')
        sheets[str(cid)] = base64.b64encode(jpg).decode('ascii')
        if cid == 102:
            encode((frame(t) if t >= 1500 else bytes(80) for t in range(DURATION)),
                   '-vf', 'scale=80:48:flags=neighbor,format=yuv420p,fps=4',
                   '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-g', '12', str(video))
    assert len(set(sheets.values())) == len(CIDS), '三个分 P 的正文必须不同'
    return base64.b64encode(video.read_bytes()).decode('ascii'), sheets


SETUP = """async ({bvid, duration, cids, sheets, mode}) => {
  const pages = cids.map((cid, i) => ({page:i+1, cid, duration}));
  const audit = self.audit = {metadata:[], images:[], errors:[], failures:0};
  function reject(why) { audit.errors.push(why); throw Error(why); }
  self.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.origin === 'https://bimp.hdslb.com') {
      const cid = url.pathname.match(/^[/]videoshotpvhdboss[/]([0-9]+)_sample-0004[.]jpg$/)?.[1];
      if (!sheets[cid] || options.credentials !== 'omit') reject('unexpected JPEG ' + input);
      const failCid = mode === 'retry' ? '102' : mode === 'peer-retry' ? '103' : '';
      if (cid === failCid && audit.failures < 2) {
        audit.failures++;
        throw new TypeError('temporary connection loss');
      }
      audit.images.push(Number(cid));
      return new Response(Uint8Array.from(atob(sheets[cid]), c=>c.charCodeAt(0)), {
        headers: {'Content-Type':'image/jpeg'}
      });
    }
    if (url.origin !== 'https://api.bilibili.com' || url.searchParams.get('bvid') !== bvid) {
      reject('unexpected URL ' + input);
    }
    const cid = Number(url.searchParams.get('cid'));
    const ok = data => Response.json({code:0, data});
    switch (url.pathname) {
      case '/x/player/pagelist': return ok(pages);
      case '/x/player/v2': return ok({bvid, cid, view_points:[]});
      case '/x/web-interface/view': return ok({bvid, aid:1, pages});
      case '/x/player/videoshot': {
        if (!sheets[cid] || url.searchParams.get('index') !== '1' || options.credentials !== 'omit') {
          reject('unexpected videoshot ' + input);
        }
        audit.metadata.push(cid);
        const image = [1,2,3,4].map(n=>'//bimp.hdslb.com/videoshotpvhdboss/'+cid+'_sample-000'+n+'.jpg');
        const index = [0];
        for (let t=0; t<duration; t+=5) index.push(t);
        return ok({bvid, cid, image, index, img_x_len:10, img_y_len:10, img_x_size:80, img_y_size:48});
      }
      default: reject('unexpected API ' + input);
    }
  };
  // 默认用例不写入任何偏好，可以同时排查新安装时未开启的回归。
  if (mode === 'off' || mode === 'suggest') await chrome.storage.sync.set({ugcEnding:mode});
  return Object.keys(await chrome.storage.local.get(null));
}"""


def check(pw, root, folder, mode, extra):
    video, sheets = fixture(folder, extra)
    with pw.chromium.launch_persistent_context(
        folder / 'profile', channel='chromium', offline=True, headless=True,
        args=[f'--disable-extensions-except={root}', f'--load-extension={root}',
              '--disable-background-networking', '--disable-sync', '--mute-audio',
              '--host-resolver-rules=MAP * ~NOTFOUND'],
    ) as ctx:
        ctx.set_default_timeout(15000)
        ctx.route('**/*', offline)
        worker = next(iter(ctx.service_workers), None) or ctx.wait_for_event('serviceworker')
        keys = worker.evaluate(SETUP, dict(bvid=BVID, duration=DURATION, cids=CIDS, sheets=sheets, mode=mode))
        assert not keys, keys
        page = ctx.new_page()
        failures = []
        page.on('pageerror', lambda error: failures.append(str(error)))
        play(page, 2, video)
        if mode in ('retry', 'peer-retry'):
            # 真实等待跨过退避期，确认播放不中断、失败结果不进入缓存、可用的参考图仍能复用。
            page.wait_for_timeout(2500)
            initial = snapshot(worker, page, 102)['state']
            assert '自动重试' in initial['hint'], initial
            sources = [s['src'] for s in initial['segments']]
            assert sources == (['peerEndingHint'] if mode == 'peer-retry' else []), initial
            page.wait_for_timeout(15000)
            assert worker.evaluate('self.audit.failures') == 2
            page.wait_for_timeout(16000)
        page.evaluate("""async t => {
          const v = document.querySelector('video');
          const seeked = new Promise(done => v.addEventListener('seeked', done, {once:true}));
          v.currentTime = t;
          await seeked;
          v.playbackRate = 2;
        }""", START - 5)
        page.wait_for_function(
            'end => window.seeks.length || document.querySelector("video").currentTime >= end',
            arg=START + 17, timeout=25000)
        page.evaluate("document.querySelector('video').pause()")
        calls = page.evaluate('window.seeks')
        native = page.evaluate('window.nativeSeeks')
        state = snapshot(worker, page, 102)['state']
        audit = worker.evaluate('self.audit')
        expected = [] if mode == 'off' else CIDS
        assert not failures and not audit['errors'], (failures, audit)
        assert sorted(audit['images']) == expected, audit
        expected_meta = sorted(expected + {'retry': [102], 'peer-retry': [103]}.get(mode, []))
        assert sorted(audit['metadata']) == expected_meta, audit
        assert not worker.evaluate("""async () => Object.keys(await chrome.storage.local.get(null))
          .filter(key => key.startsWith('fpClip:'))"""), '预览样本不能写入学习库'
        ed = [s for s in state['segments'] if s['type'] == 'ed']
        if extra or mode == 'off':
            assert not ed, (ed, state)
        else:
            assert len(ed) == 1 and START <= ed[0]['from'] <= START + 11, state
            assert abs(ed[0]['to'] - DURATION) <= 1, ed
        if mode in ('default', 'retry', 'peer-retry') and not extra:
            assert ed[0]['src'] == 'peerEnding', ed
            assert len(calls) == 1 and START <= calls[0]['from'] <= START + 12, (calls, state)
            assert abs(calls[0]['to'] - (DURATION - 0.15)) <= 0.2, calls
        else:
            assert not calls and len(native) == 1, (calls, native, state)
        print(f'PASS P2 first visit, {mode}, unique tail {extra}s, ED {ed}, seeks {calls}', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('extension', type=Path, nargs='?', default=ROOT)
    root = parser.parse_args().extension.resolve()
    if not (root / 'manifest.json').is_file():
        parser.error(f'找不到 {root / "manifest.json"}')
    with sync_playwright() as pw:
        for mode, extra in [('default', 0), ('default', 25), ('suggest', 0), ('off', 0), ('retry', 0), ('peer-retry', 0)]:
            with TemporaryDirectory() as tmp:
                check(pw, root, Path(tmp), mode, extra)


if __name__ == '__main__':
    main()
