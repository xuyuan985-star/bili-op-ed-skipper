"""在临时 Chromium 中离线加载 MV3 扩展，检查跨世界跳过和设置同步。

    python -m pip install "playwright>=1.49"
    python -m playwright install chromium
    python -B test/extension_smoke.py [已解压的扩展目录]
"""
import argparse
import base64
import re
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
HOME = 'https://www.bilibili.com/'
URL = HOME + 'video/BV1SmokeTest/'
PAGE = """<!doctype html><meta charset="utf-8">
<div class="bpx-player-video-wrap"><video data-time="12"></video></div>
<script>
  // 在页面世界记录调用。时间通过 DOM 与隔离世界共享，video 没有任何媒体源。
  window.seeks = [];
  window.player = {seek(t) {
    window.seeks.push(t);
    document.querySelector('video').dataset.time = String(t);
  }};
</script>"""

SETUP = """async () => {
  self.fetch = async input => {
    const url = new URL(input);
    if (url.origin !== 'https://api.bilibili.com') throw Error('Unexpected URL ' + url);
    const base = {cid: 42, bvid: 'BV1SmokeTest'};
    if (url.pathname === '/x/player/pagelist') {
      return Response.json({code: 0, data: [{...base, page: 1, duration: 600}]});
    }
    if (url.pathname === '/x/player/v2') {
      return Response.json({code: 0, data: {...base, view_points: [
        {content: '片头', from: 5, to: 55}
      ]}});
    }
    throw Error('Unexpected URL ' + url);
  };
  await chrome.storage.local.set({marks: {
    'v:bv1smoketest:p1': {op: {from: 10, to: 40}, ed: {from: 480, to: 530}}
  }});
  return chrome.runtime.getURL('popup/popup.html');
}"""

# 原生 video 状态只在扩展的隔离世界替换。保留真实 manifest、后台、注入、
# 消息传递、存储和页面世界的播放器桥接。
ATTACH_CLOCK = """async url => {
  const [tab] = await chrome.tabs.query({url});
  const [injection] = await chrome.scripting.executeScript({
    target: {tabId: tab.id},
    func: () => {
      if (!window.BiliOpedParse || window.player) return false;
      const v = document.querySelector('video');
      Object.defineProperties(v, {
        currentTime: {get() {return +v.dataset.time}, set(t) {v.dataset.time = String(t)}},
        duration: {value: 600}, readyState: {value: 4}, paused: {value: false}
      });
      v.dispatchEvent(new Event('loadedmetadata'));
      v.dispatchEvent(new Event('timeupdate'));
      return true;
    }
  });
  if (!injection.result) throw Error('Expected extension in isolated world');
}"""


def offline(route):
    url = route.request.url
    if url in (HOME, URL):
        route.fulfill(content_type='text/html; charset=utf-8', body=PAGE)
    elif url.startswith('chrome-extension://'):
        route.continue_()
    else:
        route.abort()


def check_native(page):
    # 纯色、无声、可寻址的本地测试片。实际使用 Chromium 的解码器及原生 seek 事件。
    with TemporaryDirectory() as tmp:
        path = Path(tmp) / 'clock.webm'
        subprocess.run([
            'ffmpeg', '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=black:s=32x32:r=2:d=600',
            '-an', '-c:v', 'libvpx', '-g', '10', '-threads', '1', str(path),
        ], check=True, timeout=30)
        blob = base64.b64encode(path.read_bytes()).decode('ascii')
    page.bring_to_front()
    page.reload()
    expect(page.locator('#range-op')).to_contain_text('投稿章节')
    page.evaluate("""async data => {
      delete window.player;
      const v = document.querySelector('video');
      const ready = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('Metadata timeout')), 6000);
        v.onloadedmetadata = () => { clearTimeout(timer); resolve(); };
        v.onerror = () => reject(Error('Unable to decode test video'));
      });
      v.muted = true;
      v.src = 'data:video/webm;base64,' + data;
      await ready;
      v.currentTime = 12;
      await Promise.race([v.play(), new Promise((_, reject) => {
        setTimeout(() => reject(Error('Play timeout')), 6000);
      })]);
    }""", blob)
    page.wait_for_function("""() => {
      const v = document.querySelector('video');
      return !v.seeking && v.currentTime >= 54.9 && v.currentTime < 60;
    }""", timeout=4500)
    expect(page.locator('#toast')).to_contain_text('已跳过片头')
    page.evaluate("document.querySelector('video').currentTime = 12")
    page.wait_for_function("""() => {
      const v = document.querySelector('video');
      return !v.seeking && v.currentTime >= 13 && v.currentTime < 16;
    }""", timeout=3500)
    page.evaluate("document.querySelector('video').pause()")
    print('PASS native HTMLVideoElement seek and replay on a silent local test video')


def check(context, native):
    context.route('**/*', offline)
    worker = next(iter(context.service_workers), None) or context.wait_for_event('serviceworker')
    popup_url = worker.evaluate(SETUP)
    page = context.new_page()
    page.goto(URL)
    expect(page.locator('#range-op')).to_contain_text('00:40')
    assert page.evaluate('!!window.player && !window.BiliOpedParse')
    worker.evaluate(ATTACH_CLOCK, URL)
    video = page.locator('video')
    expect(video).to_have_attribute('data-time', '40')
    expect(page.locator('#bili-oped-bridge')).to_have_attribute('data-ack', re.compile(r'.+\|player$'))
    assert page.evaluate('window.seeks') == [40]

    page.locator('#toggle').click()
    expect(page.locator('#range-ed')).to_contain_text('已禁用')
    page.eval_on_selector('video', """v => {
      v.dataset.time = '490';
      v.dispatchEvent(new Event('timeupdate'));
    }""")
    expect(page.locator('#status')).to_contain_text('08:10')
    expect(video).to_have_attribute('data-time', '490')
    state = worker.evaluate("""async url => {
      const [tab] = await chrome.tabs.query({url});
      return (await chrome.tabs.sendMessage(tab.id, {cmd: 'getState'})).state;
    }""", URL)
    assert state['disabled'] and state['time'] == 490 and not state['segments'], state
    page.locator('#toggle').click()
    expect(video).to_have_attribute('data-time', '530')
    assert page.evaluate('window.seeks') == [40, 530]
    print('PASS MV3 manual skips, bridge acknowledgements and per-video toggle')

    # 新文档无手动标记。默认章节建议须保持当前进度，切换到自动后才允许跳。
    worker.evaluate('() => chrome.storage.local.set({marks: {}})')
    page.reload()
    expect(page.locator('#range-op')).to_contain_text('章节建议')
    worker.evaluate(ATTACH_CLOCK, URL)
    expect(page.locator('#status')).to_contain_text('00:12')
    expect(video).to_have_attribute('data-time', '12')
    assert page.evaluate('window.seeks') == []

    popup = context.new_page()
    popup.goto(popup_url)
    mode = popup.locator('select#ugcChapters')
    expect(mode).to_have_value('suggest')
    mode.select_option('auto')
    page.bring_to_front()
    expect(page.locator('#range-op')).to_contain_text('投稿章节')
    expect(video).to_have_attribute('data-time', '55')
    assert page.evaluate('window.seeks') == [55]
    print('PASS MV3 chapter lookup, popup mode change and live settings sync')

    # 让弹窗在视频标签页保持激活时初始化，验证自定义系列与本地清空。
    page.bring_to_front()
    popup.reload()
    fp_mode = popup.locator('select#ugcFingerprint')
    expect(fp_mode).to_have_value('off')
    expect(popup.locator('#fp-alias')).to_be_visible()
    popup.locator('#fp-alias').fill('本地测试系列')
    popup.locator('#fp-save').click()
    expect(popup.locator('#fp-note')).to_contain_text('已保存')
    for setting in ('auto', 'cautious', 'suggest'):
        fp_mode.select_option(setting)
        popup.wait_for_function("async m => (await chrome.storage.sync.get('ugcFingerprint')).ugcFingerprint === m",
                                arg=setting)
    popup.reload()
    expect(fp_mode).to_have_value('suggest')
    worker.evaluate('''async () => chrome.storage.local.set({
      'fpClip:88': {cid:'88'}, marks:{'v:bvanother:p1':{op:{from:1,to:5}}}
    })''')
    popup.locator('#fp-clear').click()
    popup.locator('#fp-clear').click()
    expect(popup.locator('#fp-note')).to_contain_text('指纹已清空')
    expect(fp_mode).to_have_value('off')
    local = worker.evaluate('() => chrome.storage.local.get(null)')
    assert local['fpAliases']['BV1SmokeTest'] == '本地测试系列'
    assert 'fpClip:88' not in local and local['fpEpoch'] and 'v:bvanother:p1' in local['marks']
    print('PASS MV3 custom group, opt-in switch and isolated fingerprint deletion')

    # 非播放页进入 SPA 播放路由，检查后台按清单补注入以及重复注入保护。
    page.goto(HOME)
    page.evaluate('url => history.pushState(null, "", url)', URL)
    expect(page.locator('#bili-oped-host')).to_have_count(0)
    inject = """async url => {
      const [tab] = await chrome.tabs.query({url});
      return chrome.runtime.sendMessage({cmd: 'ensureInjected', tabId: tab.id});
    }"""
    first = popup.evaluate(inject, URL)
    assert first['injected'], first
    expect(page.locator('#range-op')).to_contain_text('投稿章节')
    repeated = popup.evaluate(inject, URL)
    assert not repeated['injected'], repeated
    worker.evaluate(ATTACH_CLOCK, URL)
    expect(video).to_have_attribute('data-time', '55')
    assert page.evaluate('window.seeks') == [55]
    print('PASS MV3 late injection and duplicate prevention')
    if native:
        check_native(page)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('extension', type=Path, nargs='?', default=ROOT)
    parser.add_argument('--native', action='store_true', help='另用 FFmpeg 生成无声视频测试原生跳转')
    args = parser.parse_args()
    root = args.extension.resolve()
    if not (root / 'manifest.json').is_file():
        parser.error(f'找不到 {root / "manifest.json"}')
    with TemporaryDirectory() as profile, sync_playwright() as pw:
        ctx = pw.chromium.launch_persistent_context(
            profile, channel='chromium', headless=True, offline=True,
            args=[f'--disable-extensions-except={root}', f'--load-extension={root}',
                  '--disable-background-networking', '--disable-sync',
                  '--host-resolver-rules=MAP * ~NOTFOUND'])
        try:
            ctx.set_default_timeout(12000)
            check(ctx, args.native)
        finally:
            ctx.close()


if __name__ == '__main__':
    main()
