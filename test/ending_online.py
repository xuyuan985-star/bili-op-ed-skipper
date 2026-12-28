'''联网回归：用全新浏览器配置从《蜡笔小新》P2 或 P1 首次进入，不播放或保存音视频。'''
import argparse
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]

QUERY = '''async page => {
    const start = performance.now();
    const media = { id: 'BV1aSHZ66Efe', kind: 'video', type: 'video', page };
    const info = await chrome.runtime.sendMessage({cmd: 'getSkip', media, chapters: true});
    if (!info.ok) throw Error(info.error || '无法获取分 P 列表');
    const {duration, cid, endingPeers: peers} = info;
    const result = await chrome.runtime.sendMessage({
        cmd: 'getEnding', media: {...media, cid, duration, peers}
    });
    return {duration, chapters: info.chapters.length, candidates: peers.map(p => p.page),
            result, ms: Math.round(performance.now() - start)};
}'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--part', type=int, choices=(1, 2), default=2)
    part = parser.parse_args().part
    with TemporaryDirectory() as profile, sync_playwright() as pw:
        ctx = pw.chromium.launch_persistent_context(
            profile, channel='chromium', headless=True,
            args=[f'--disable-extensions-except={ROOT}', f'--load-extension={ROOT}',
                  '--disable-background-networking', '--disable-sync'])
        try:
            worker = next(iter(ctx.service_workers), None) or ctx.wait_for_event(
                'serviceworker', timeout=10000)
            page = ctx.new_page()
            page.goto(worker.evaluate("()=>chrome.runtime.getURL('popup/popup.html')"))
            report = page.evaluate(QUERY, part)
            print(f'BV1aSHZ66Efe P{part}', report, flush=True)
            assert report['chapters'] == 0 and report['candidates'][:2] == [3 - part, 3], report
            assert report['result']['ok'], '图集或接口不可用，未完成验证'
            seg = report['result']['segment']
            assert seg and seg['type'] == 'ed' and seg['votes'] >= 2, report
            assert 1268.5 <= seg['from'] <= 1275 and seg['to'] == report['duration'], report
        finally:
            ctx.close()


if __name__ == '__main__':
    main()
