"""离线真实 MV3 指纹测试。依赖 Playwright Chromium 和带 libvpx / libopus 的 FFmpeg。

    python -B test/fingerprint_browser.py [解压的扩展目录]
    python -B test/fingerprint_browser.py --discover
    python -B test/fingerprint_browser.py --probe
    python -B test/fingerprint_browser.py --prefix-test

默认以首集手动标记做样本。--discover 不设任何标记，让前两集自动学出片头，
再在第三集验证仅靠实时证据的跳转。--probe 单独比较两次播放的同位指纹。
手动标记测试和短前缀测试会把当前合成视频的缩略图拼成 JPEG，经过真实后台和解码流程。
--prefix-test 用首集完整标记检查仅共用前 6 秒或 8 秒时是否保留正文。

影片只在临时目录生成。音频是变频带白噪声，画面是变化的灰度格子。
两种信号分别测试，不访问站点，不需麦克风，不依赖外部媒体。
"""
import argparse
import base64
from pathlib import Path
import statistics
import subprocess
from tempfile import TemporaryDirectory

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
BVID = 'BV1FakeSignal'
URL = 'https://www.bilibili.com/video/' + BVID + '/?p='
PAGE = """<!doctype html><meta charset="utf-8">
<div class="bpx-player-video-wrap"><video muted></video></div>
<script>
  const video = document.querySelector('video');
  window.seeks = [];
  window.nativeSeeks = [];
  video.addEventListener('seeking', () => window.nativeSeeks.push(video.currentTime));
  window.player = {seek(to) {
    window.seeks.push({from:video.currentTime, to});
    video.currentTime = to;
  }};
</script>"""

SETUP = """async ({bvid, mode, train, sheets}) => {
  self.readSheets = [];
  const pages = [1, 2, 3].map(page => ({page, cid:100+page, duration:120}));
  self.fetch = async input => {
    const url = new URL(input);
    if (url.origin === 'https://i0.hdslb.com') {
      const cid = url.pathname.match(/^[/]bfs[/]videoshot[/]([0-9]+)[.]jpg$/)?.[1];
      if (!sheets[cid]) throw Error('Unexpected sheet');
      self.readSheets.push(Number(cid));
      return new Response(Uint8Array.from(atob(sheets[cid]), c => c.charCodeAt(0)));
    }
    if (url.origin !== 'https://api.bilibili.com') throw Error('Unexpected host');
    const cid = url.searchParams.get('cid');
    if (url.pathname === '/x/player/videoshot' && sheets[cid]) {
      return Response.json({code:0, data:{bvid, cid, image:['//i0.hdslb.com/bfs/videoshot/'+cid+'.jpg'],
        img_x_len:10, img_y_len:1, img_x_size:80, img_y_size:48, index:[0,0,4,8,12,16,20,24,28,32,36]}});
    }
    const data = url.pathname === '/x/player/pagelist' ? pages :
      url.pathname === '/x/web-interface/view' ? {bvid, aid:1, pages} : null;
    if (!data) throw Error('Unexpected endpoint ' + url.pathname);
    return Response.json({code:0, data});
  };
  await chrome.storage.sync.set({ugcFingerprint:mode, ugcChapters:'off', autoSkipOp:false});
  if (train) {
    const key = 'v:' + bvid.toLowerCase() + ':p1';
    await chrome.storage.local.set({marks:{[key]:{op:{from:5,to:27}}}});
  }
}"""

PLAY = """async data => {
  const v = document.querySelector('video');
  const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
  v.src = URL.createObjectURL(new Blob([bytes], {type:'video/webm'}));
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('Local video load timeout')), 7000);
    v.onloadedmetadata = () => {clearTimeout(timeout); resolve()};
    v.onerror = () => reject(Error('Local video failed to load'));
  });
  await Promise.race([v.play(), new Promise((_, reject) =>
    setTimeout(() => reject(Error('Local video playback timeout')), 7000))]);
}"""

PROBE = """async ({url, intro}) => {
  const [tab] = await chrome.tabs.query({url});
  const [injection] = await chrome.scripting.executeScript({
    target:{tabId:tab.id}, args:[intro],
    func:async intro => {
      const v = document.querySelector('video');
      const sampler = new BiliOpedSampler(v);
      const saved = [];
      const started = performance.now();
      try {
        while (saved.length < 16 && performance.now() - started < 45000) {
          if (v.currentTime >= intro + saved.length * .5 + .1) {
            const {a, v:frame} = sampler.sample();
            saved.push([v.currentTime, a, frame]);
          }
          await new Promise(resolve => setTimeout(resolve, 35));
        }
      } finally {
        sampler.close();
      }
      return saved;
    }
  });
  return injection.result;
}"""


def media(kind, intro, folder, shared=22):
    """片头前静音黑场。片头后附加不同信号，用于确认重复片段已经结束。"""
    base = 'color=black:s=80x48:r=6:d=120'
    if kind == 'audio':
        phase = '12.9898*floor((pts/48000+.28)*1.3)+78.233*floor(8*log(b+1))'
        phase += f'+if(gte(pts,{shared*48000}),{intro}*948.53,0)'
        gain = f'(0.001+gt(mod(abs(43758.5453*sin({phase})),1),0.52))'
        noise = ('anoisesrc=a=0.18:c=white:r=48000:d=30:seed=96,'
                 f"afftfilt=real='re*{gain}':imag='im*{gain}':win_size=2048:overlap=0.5,"
                 f'adelay={intro*1000}:all=1,apad=whole_dur=120')
        audio = ['-f', 'lavfi', '-i', noise, '-c:a', 'libopus', '-b:a', '64k']
    else:
        phase = f'12.9898*floor((T-{intro}+.2)*1.6)+78.233*floor(X/8)+34.19*floor(Y/6)'
        phase += f'+if(gte(T,{intro+shared}),{intro}*948.53,0)'
        base += (f",geq=lum='if(between(T,{intro},{intro+29.99}),"
                 f"25+200*mod(abs(43758.5453*sin({phase})),1),16)':cb=128:cr=128")
        audio = ['-an']
    path = folder / f'{kind}-{intro}.webm'
    subprocess.run([
        'ffmpeg', '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', base, *audio,
        '-c:v', 'libvpx', '-g', '6', '-threads', '1', str(path),
    ], check=True, timeout=120)
    return base64.b64encode(path.read_bytes()).decode('ascii')


def preview_sheet(path):
    data = subprocess.run([
        'ffmpeg', '-v', 'error', '-nostdin', '-i', str(path),
        '-vf', "select='not(mod(n,24))',tile=10x1", '-frames:v', '1',
        '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '2', '-',
    ], check=True, capture_output=True, timeout=30).stdout
    return base64.b64encode(data).decode('ascii')


def offline(route):
    url = route.request.url
    if url in (URL + '1', URL + '2', URL + '3'):
        route.fulfill(content_type='text/html; charset=utf-8', body=PAGE)
    elif url.startswith('chrome-extension://'):
        route.continue_()
    else:
        route.abort()


def play(page, part, data):
    page.goto(URL + str(part))
    page.bring_to_front()
    expect(page.locator('#bili-oped-host')).to_have_count(1)
    # 从 0 秒自然播放，不预先 seek，给解码器和 Web Audio 正常的启动时间。
    page.evaluate(PLAY, data)


def probe(page, worker, kind, clips):
    hashes = []
    for part, (start, data, _) in enumerate(clips, 1):
        play(page, part, data)
        rows = worker.evaluate(PROBE, dict(url=page.url, intro=start))
        page.evaluate("document.querySelector('video').pause()")
        assert rows and len(rows) == 16, rows
        active = 1 if kind == 'audio' else 2
        assert all(row[3 - active] is None for row in rows), rows
        values = [row[active] for row in rows]
        assert len(set(values) - {None}) >= 7, rows
        hashes.append(values)
    distances = [(a ^ b).bit_count() for a, b in zip(*hashes) if a is not None and b is not None]
    assert len(distances) >= 12 and statistics.median(distances) <= 5, distances
    print(f'PASS {kind} sampler, aligned bit distances: {distances}', flush=True)


def snapshot(worker, page, cid):
    return worker.evaluate("""async ({url, cid}) => {
      const [tab] = await chrome.tabs.query({url});
      const response = await chrome.tabs.sendMessage(tab.id, {cmd:'getState'});
      const key = 'fpClip:' + cid;
      return {state:response.state, clip:(await chrome.storage.local.get(key))[key]};
    }""", dict(url=page.url, cid=cid))


def playback(page, worker, kind, clips, discover, prefix_test):
    previous = {}
    for part, (intro, data, shared) in enumerate(clips, 1):
        # 只有带手动标记的第一集需要关闭自动跳过，以便采集到完整样本。
        worker.evaluate('(value) => chrome.storage.sync.set({autoSkipOp:value})', discover or part > 1)
        play(page, part, data)
        expect_jump = not prefix_test and part == len(clips)
        page.wait_for_function(
            "() => window.seeks.length || document.querySelector('video').currentTime >= " +
            str(intro + (21 if expect_jump else 27)), timeout=65000)
        page.evaluate("document.querySelector('video').pause()")
        calls = page.evaluate('window.seeks')
        status = snapshot(worker, page, 100 + part)
        clip = status.get('clip') or {}
        rows = clip.get('rows', [])
        active = 1 if kind == 'audio' else 2
        assert clip.get('group') == 'video:1', status
        assert len(rows) >= (8 if expect_jump else 36), status
        assert all(row[active] is not None and row[3-active] is None for row in rows), rows
        # 给出相同媒体位置的实测位差，用于区分低帧率错位、漏采样和跳转失败。
        current = {r[0] - 2 * intro: r[active] for r in rows if 0 <= r[0] - 2 * intro < 44}
        if previous:
            overlap = sorted(current.keys() & previous.keys())
            errors = [(current[b] ^ previous[b]).bit_count() for b in overlap]
            print(f'{kind} aligned bit distances ({len(errors)} bins): {errors}', flush=True)
            if prefix_test:
                # 检查测试输入。防止采样失败或样本根本不同而出现虚假的「未误跳」。
                limit = 7 if kind == 'audio' else 5
                matches = sum(d <= limit for b, d in zip(overlap, errors) if b < 2 * shared)
                different = sum(d >= 9 for b, d in zip(overlap, errors) if b >= 2 * shared + 2)
                assert matches >= 9 and different >= 12, (part, shared, matches, different, errors)
        # 共用前缀的两集均须与标记长片头的首集对照。
        if not prefix_test or part == 1:
            previous = current
        segments = status['state']['segments']
        assert not any(s['type'] == 'ed' for s in segments), segments
        if expect_jump:
            expected = 'audio' if kind == 'audio' else 'visual'
            assert any(s['type'] == 'op' and s['src'] == expected for s in segments), status
            assert len(calls) == 1, (calls, status)
            call = calls[0]
            assert intro + 3.8 <= call['from'] < intro + 20, call
            if kind == 'video':
                if discover:
                    assert intro + 8 <= call['from'] < intro + 11.5, call
                else:
                    assert call['from'] < intro + 6, call
            assert abs(call['to'] - intro - 22) <= 1, call
            assert abs(page.evaluate("document.querySelector('video').currentTime") - call['to']) < 1, call
            print(f'PASS {kind} episode {part}, jump from {call["from"]:.2f} to {call["to"]:.2f}s', flush=True)
        else:
            assert not calls, calls
            if prefix_test:
                native_seeks = page.evaluate('window.nativeSeeks')
                assert not native_seeks, native_seeks
                if part == 1:
                    assert any(s['src'] == 'manual' and s['from'] == 5 and s['to'] == 27
                               for s in segments), segments
                else:
                    assert not any(s['src'] in ('audio', 'visual') for s in segments), segments
                    print(f'PASS {kind} episode {part}, {shared}s prefix, body preserved', flush=True)
                    continue
            if discover and part == 2:
                assert len(clip['learned']) == 1, status
                op = clip['learned'][0]
                print(f'Learned {kind} OP: {op["from"]:.2f}-{op["to"]:.2f}s', flush=True)
                assert op['type'] == 'op' and abs(op['from'] - intro) <= 1, op
                assert abs(op['to'] - intro - 22) <= 1, op
            print(f'PASS {kind} episode {part}, {len(rows)} local fingerprints '
                  f'(first at {rows[0][0] / 2:.1f}s), no skip', flush=True)


def check(pw, root, folder, kind, clips, args):
    with pw.chromium.launch_persistent_context(
        folder / ('profile-' + kind), channel='chromium', offline=True, headless=True,
        args=[f'--disable-extensions-except={root}', f'--load-extension={root}',
              '--disable-background-networking', '--disable-sync', '--mute-audio',
              '--host-resolver-rules=MAP * ~NOTFOUND'],
    ) as ctx:
        ctx.set_default_timeout(15000)
        ctx.route('**/*', offline)
        worker = next(iter(ctx.service_workers), None) or ctx.wait_for_event('serviceworker')
        train = not (args.discover or args.probe)
        sheets = {str(100+i): preview_sheet(folder / f'video-{intro}.webm')
                  for i, (intro, _, _) in enumerate(clips, 1) if kind == 'video' and train and i > 1}
        worker.evaluate(SETUP, dict(bvid=BVID, mode='off' if args.probe else 'auto', train=train, sheets=sheets))
        page = ctx.new_page()
        failures = []
        page.on('pageerror', lambda error: failures.append(str(error)))
        if args.probe:
            probe(page, worker, kind, clips)
        else:
            playback(page, worker, kind, clips, args.discover, args.prefix_test)
        if sheets:
            reads = worker.evaluate('self.readSheets')
            assert reads == list(map(int, sheets)), f'预览图读取次数或分 P 错误，实际为 {reads}'
        assert not failures, failures
        page.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('extension', type=Path, nargs='?', default=ROOT)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--discover', action='store_true', help='无需手动标记，连续测试三集')
    mode.add_argument('--probe', action='store_true', help='只验证两次实播指纹的一致性')
    mode.add_argument('--prefix-test', action='store_true', help='验证共用 6 或 8 秒片头后不会跳过正文')
    parser.add_argument('--kind', choices=['audio', 'video'], help='仅测单一信号')
    args = parser.parse_args()
    root = args.extension.resolve()
    if not (root / 'manifest.json').is_file():
        parser.error(f'找不到 {root / "manifest.json"}')
    with TemporaryDirectory() as tmp:
        folder = Path(tmp)
        for kind in ([args.kind] if args.kind else ['audio', 'video']):
            starts = (5, 8, 3) if args.discover or args.prefix_test else (5, 8)
            lengths = (22, 6, 8) if args.prefix_test else (22,) * len(starts)
            clips = [(start, media(kind, start, folder, shared), shared) for start, shared in zip(starts, lengths)]
            with sync_playwright() as pw:
                check(pw, root, folder, kind, clips, args)


if __name__ == '__main__':
    main()
