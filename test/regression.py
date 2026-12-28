"""离线播放回归测试。需要 Python 3 和安装了 Chromium 或 Edge 的 Playwright。

    python -m pip install "playwright>=1.49"
    python -m playwright install chromium
    python -B test/regression.py -v
    python -B test/regression.py --edge -v

所有网页、接口响应和播放时间都是合成的。网络已禁用，不读取真实音视频。
使用同一页面模拟两个执行环境和 chrome 消息，覆盖清单内的脚本及识别模块。
"""
import json
from pathlib import Path
import sys
import unittest

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
ORIGIN = 'https://www.bilibili.com'
VIDEO = '/video/BV1Qx411V7qS'
MODULES = {f'{ORIGIN}/lib/{file.name}': file for file in (ROOT / 'lib').glob('*.js')}
HTML = ('<!doctype html><body><div class="bpx-player-container" data-screen="normal">'
        '<div class="bpx-player-video-wrap"><video></video></div></div></body>')
ED = {'clipType': 'CLIP_TYPE_ED', 'start': 1340, 'end': 1429}

BOOTSTRAP = r"""async opts => {
  // 没有媒体源。用可写的播放器状态精确控制定时器、拖动和换播放器。
  function video(node) {
    return Object.defineProperties(node, {
      currentTime: {value: 0, writable: true},
      currentSrc: {value: opts.src || '', writable: true},
      duration: {value: 1500, writable: true},
      paused: {value: false, writable: true},
      seeking: {value: false, writable: true},
      ended: {value: false, writable: true},
      readyState: {value: 4}
    });
  }
  const saved = {marks: opts.marks || {}, disabled: {}};
  function respond(cb, result) {
    return cb ? cb(result) : Promise.resolve(result);
  }
  const listeners = [], storageListeners = [];
  const f = window.fixture = {
    v: video(document.querySelector('video')),
    saved, seeks: [], requests: [], lookups: [], messages: [], toasts: [], offline: opts.offline,
    settings: opts.settings || {}, syncWrites: [],
    screen(mode) {
      document.querySelector('.bpx-player-container').dataset.screen = mode;
    },
    replaceVideo() {
      const next = video(document.createElement('video'));
      this.v.replaceWith(next);
      this.v = next;
    },
    msg(cmd, extra = {}) {
      let result;
      for (const fn of listeners) fn({cmd, ...extra}, {}, response => {result = response});
      return result;
    },
    msgAsync(cmd, extra = {}) {
      return new Promise(resolve => {
        for (const fn of listeners) fn({cmd, ...extra}, {}, resolve);
      });
    },
    panel(id) {
      return document.querySelector('#bili-oped-host').shadowRoot.getElementById(id);
    },
    drag(time) {
      this.v.seeking = true;
      this.v.currentTime = time;
      this.v.dispatchEvent(new Event('seeking'));
      this.v.dispatchEvent(new Event('timeupdate'));
      this.v.seeking = false;
      this.v.dispatchEvent(new Event('seeked'));
    },
    opPoint(edge) {
      this.panel('card').querySelector('[data-mark=op-' + edge + ']').click();
    },
    markOp() {
      this.v.currentTime = 11;
      this.opPoint('from');
      this.v.currentTime = 35;
      this.opPoint('to');
    }
  };
  window.player = {
    seek(t) {
      f.seeks.push(t);
      if (!opts.swallowFirst || f.seeks.length > 1) f.v.currentTime = t;
    },
    pause() {f.v.paused = true}
  };
  Object.assign(window.chrome ||= {}, {
    runtime: {
      id: 'offline-test',
      onMessage: {addListener(fn) {listeners.push(fn)}},
      sendMessage(m, cb) {
        f.messages.push(m);
        if (m.cmd === 'editMarks') return window.editMarks(m).then(cb);
        if (m.cmd === 'editPreference') {
          const write = async () => cb(opts.preferenceError ? {ok:false, error:'模拟保存失败'} : await window.editPreference(m));
          if (opts.holdPreference) f.finishPreference = write;
          else void write();
          return;
        }
        if (m.cmd === 'prefetch') return respond(cb, {ok: true});
        if (m.cmd !== 'getSkip') throw Error(m.cmd);
        f.lookups.push(m);
        const reply = async () => cb(await window.lookup(m.media, {force: m.force, chapters: m.chapters}));
        if (opts.hold && f.lookups.length === 1) f.resume = reply;
        else reply();
      }
    },
    storage: {
      local: {
        get(d, cb) {return respond(cb, structuredClone(saved))},
        set(d, cb) {Object.assign(saved, structuredClone(d)); return respond(cb)}
      },
      sync: {
        get(d, cb) {return respond(cb, structuredClone({...d, ...f.settings}))},
        set(d, cb) {
          const changes = {};
          for (const [key, newValue] of Object.entries(d)) {
            changes[key] = {oldValue: f.settings[key], newValue};
          }
          f.syncWrites.push(structuredClone(d));
          Object.assign(f.settings, structuredClone(d));
          for (const fn of storageListeners) fn(changes, 'sync');
          return respond(cb);
        }
      },
      onChanged: {addListener(fn) {storageListeners.push(fn)}}
    }
  });
  window.fetch = async input => {
    const url = new URL(input);
    f.requests.push(url.pathname);
    let payload;
    if (url.pathname.endsWith('/season')) {
      const first = {id: 101, cid: 11, duration: 1500000,
        skip: opts.empty ? {} : {op: {start: 132, end: 231}, ed: {start: 1340, end: 1429}}};
      if (opts.onlyOp) delete first.skip.ed;
      const second = {id: 102, cid: 12, duration: 1500000, skip: {}};
      payload = {code: 0, result: {season_id: 7, episodes: [first, second]}};
    } else if (url.pathname.endsWith('/playurl')) {
      if (f.offline) throw Error('synthetic network outage');
      payload = {code: 0, result: {clip_info_list: opts.clips || []}};
    } else if (url.pathname === '/x/player/pagelist') {
      payload = {code: 0, data: [{cid: 99, page: 1, duration: 1500, part: '示例'}]};
      if (opts.multi) payload.data.push({cid: 100, page: 2, duration: 1500, part: '续集'});
    } else if (url.pathname === '/x/player/v2') {
      payload = {code: 0, data: {cid: 99, bvid: 'BV1Qx411V7qS', aid: 10, view_points: [
        {content: '片头', from: 10, to: 50}, {content: '正文', from: 50, to: 1430},
        {content: '片尾', from: 1430, to: 1500}
      ]}};
    } else {
      throw Error('Unexpected API path ' + url.pathname);
    }
    return {ok: true, text: async () => JSON.stringify(payload), json: async () => payload};
  };
  window.lookup = (await import('/lib/bili-api.js')).fetchSkip;
  ({editMarks: window.editMarks, editPreference: window.editPreference} = await import('/lib/mark-store.js'));
}"""


def local_only(route):
    request = route.request
    if request.resource_type == 'document' and request.url.startswith(ORIGIN + '/'):
        route.fulfill(content_type='text/html; charset=utf-8', body=HTML)
    elif request.resource_type == 'script' and request.url in MODULES:
        route.fulfill(content_type='text/javascript; charset=utf-8', path=MODULES[request.url])
    else:
        route.abort()


class Playback(unittest.TestCase):
    channel = 'chromium'

    @classmethod
    def setUpClass(cls):
        pw = sync_playwright().start()
        cls.addClassCleanup(pw.stop)
        browser = pw.chromium.launch(
            channel=cls.channel, headless=True,
            args=['--disable-background-networking', '--disable-sync',
                  '--disable-gpu', '--host-resolver-rules=MAP * ~NOTFOUND'])
        cls.addClassCleanup(browser.close)
        cls.ctx = browser.new_context(offline=True, service_workers='block')
        cls.ctx.route('**/*', local_only)
        manifest = json.loads((ROOT / 'manifest.json').read_text('utf-8'))
        cls.scripts = [ROOT / name for group in manifest['content_scripts'] for name in group['js']]

    def open(self, path='ep101', **options):
        page = self.ctx.new_page()
        self.addCleanup(page.close)
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        self.addCleanup(self.assertEqual, errors, [])
        self.js = page.evaluate
        self.page = page
        self.advance = page.clock.run_for
        page.goto(ORIGIN + (path if path.startswith('/') else '/bangumi/play/' + path))
        page.clock.install(time='2026-01-01T12:00:00Z')
        page.clock.pause_at('2026-01-01T12:00:03Z')
        self.js(BOOTSTRAP, options)
        for script in self.scripts:
            page.add_script_tag(path=script)
        self.assertEqual(errors, [])
        self.js("""() => {
          const toast = fixture.panel('toast');
          new MutationObserver(() => fixture.toasts.push(toast.textContent))
            .observe(toast, {subtree: true, childList: true, characterData: true});
        }""")

    def state(self):
        return self.js("fixture.msg('getState').state")

    def toasts(self):
        return self.js("fixture.toasts.join(' ')")

    def ranges(self):
        return [(s['type'], s['from'], s['to']) for s in self.state()['segments']]

    def at(self, seconds, wait=500):
        self.js('t => {fixture.v.currentTime = t}', seconds)
        self.advance(wait)

    def assert_playback(self, current, seeks):
        self.assertEqual(self.js('[fixture.v.currentTime, fixture.seeks]'), [current, seeks])

    def assert_panel(self, visible):
        self.assertEqual(self.js("['card', 'pill'].filter(id => fixture.panel(id).offsetWidth)"),
                         [visible] if visible else [])

    def test_panel_web_fullscreen_transitions_and_persistence(self):
        self.open()
        self.assert_panel('card')
        self.js("fixture.screen('web')")
        self.assert_panel('pill')
        self.page.keyboard.press('Alt+p')
        self.assert_panel('card')
        self.at(20)
        self.assertIn('20', self.js("fixture.panel('status').textContent"))
        self.js("fixture.panel('collapse').click()")
        self.assert_panel('pill')
        self.js("fixture.screen('normal')")
        self.advance(80)
        self.assert_panel('pill')
        self.js("fixture.screen('web')")
        self.advance(80)
        self.assert_panel('pill')
        self.js("fixture.screen('wide')")
        self.advance(150)
        self.assert_panel('card')
        self.assertEqual(self.js("fixture.syncWrites"), [])
        self.page.keyboard.press('Alt+p')
        self.assert_panel('pill')
        self.assertEqual(self.js("fixture.syncWrites"), [{'panelCollapsed': True}])

    def test_panel_native_fullscreen_restores_collapsed_preference(self):
        self.open(settings={'panelCollapsed': True})
        self.js("""() => {
          Object.defineProperty(document, 'fullscreenElement', {configurable: true,
            value: document.querySelector('.bpx-player-container')});
          document.dispatchEvent(new Event('fullscreenchange'));
        }""")
        self.assertTrue(self.js("document.fullscreenElement.contains(document.getElementById('bili-oped-host'))"))
        self.js("fixture.panel('pill').click()")
        self.assert_panel('card')
        self.js("delete document.fullscreenElement; document.dispatchEvent(new Event('fullscreenchange'))")
        self.advance(150)
        self.assert_panel('pill')
        self.assertEqual(self.js("fixture.syncWrites"), [])
        self.assertTrue(self.js("document.getElementById('bili-oped-host').parentNode === document.body"))

    def test_panel_mini_hides_without_losing_undo_or_flashing_on_rebuild(self):
        self.open()
        self.at(133)
        self.js("fixture.screen('mini')")
        self.assert_panel(None)
        self.assertTrue(self.js("fixture.panel('undo').offsetWidth > 0"))
        self.js("""() => {
          fixture.container = document.querySelector('.bpx-player-container');
          fixture.container.remove();
        }""")
        self.advance(60)
        self.assert_panel(None)
        self.js("""() => {
          const next = fixture.container.cloneNode(false);
          next.append(...fixture.container.children);
          document.body.append(next);
        }""")
        self.advance(150)
        self.assert_panel(None)
        self.js("fixture.screen('normal')")
        self.advance(150)
        self.assert_panel('card')
        self.js("fixture.panel('undo').click()")
        self.assert_playback(133, [231, 133])

    def test_panel_preferences_apply_immediately(self):
        self.open(settings={'autoCollapseFullscreen': False, 'hideInMini': False, 'panelOpacity': .55})
        self.advance(300)
        self.assertEqual(self.js("getComputedStyle(fixture.panel('card')).opacity"), '0.55')
        self.js("fixture.screen('mini')")
        self.assert_panel('card')
        self.js("fixture.screen('web')")
        self.assert_panel('card')
        self.js("chrome.storage.sync.set({autoCollapseFullscreen: true, panelOpacity: .7})")
        self.assert_panel('pill')
        self.assertEqual(self.js("getComputedStyle(fixture.panel('pill')).opacity"), '0.7')
        self.js("chrome.storage.sync.set({showPanel: false})")
        self.js("fixture.screen('normal')")
        self.advance(150)
        self.assert_panel(None)

    def test_compact_panel_expands_during_mark_without_changing_preference(self):
        self.open()
        self.assertTrue(self.js("fixture.panel('details').hidden"))
        self.js("fixture.panel('details-toggle').click()")
        self.assertFalse(self.js("fixture.panel('details').hidden"))
        self.js("fixture.panel('details-toggle').click(); fixture.panel('collapse').click()")
        self.assert_panel('pill')
        self.at(15)
        self.page.keyboard.press('Alt+1')
        self.assert_panel('card')
        self.assertFalse(self.js("fixture.panel('details').hidden"))
        self.at(38)
        self.page.keyboard.press('Alt+2')
        self.assert_panel('pill')
        self.assertTrue(self.js("fixture.settings.panelCollapsed"))
        self.assertEqual(self.js("fixture.saved.marks['ep:101'].op.to"), 38)

    def test_panel_drag_resize_clamp_and_reset(self):
        self.open()
        mouse = self.page.mouse
        def drag(handle, x, y):
            start = self.page.locator('#bili-oped-host #' + handle).bounding_box()
            mouse.move(start['x'] + 10, start['y'] + 10)
            mouse.down()
            mouse.move(x, y, steps=4)
            mouse.up()

        drag('head', 300, 180)
        self.assertEqual(self.js("fixture.syncWrites.length"), 1)
        pos = self.js("fixture.settings.panelPos")
        self.assertTrue(0 < pos['x'] < 1 and 0 < pos['y'] < 1)
        # 模拟时钟不能驱动浏览器原生的 resize，等待真正的布局事件。
        self.js("""() => {
            fixture.resized = new Promise(done => window.addEventListener('resize', () => done(true), {once:true}));
        }""")
        self.page.set_viewport_size({'width': 680, 'height': 460})
        self.js("fixture.resized")
        card = self.page.locator('#bili-oped-host #card').bounding_box()
        self.assertAlmostEqual(card['x'], pos['x'] * (680 - card['width']), delta=1)
        self.assertAlmostEqual(card['y'], pos['y'] * (460 - card['height']), delta=1)
        self.js("fixture.panel('collapse').click()")
        drag('pill', 679, 459)
        self.assert_panel('pill')
        self.assertEqual(self.js("fixture.settings.panelPos"), {'x': 1, 'y': 1})
        self.js("fixture.panel('pill').click()")
        card = self.page.locator('#bili-oped-host #card').bounding_box()
        self.assertAlmostEqual(card['x'] + card['width'], 680, delta=1)
        self.assertAlmostEqual(card['y'] + card['height'], 460, delta=1)
        self.js("fixture.panel('reset-position').click()")
        self.assertIsNone(self.js("fixture.settings.panelPos"))
        card = self.page.locator('#bili-oped-host #card').bounding_box()
        self.assertAlmostEqual(card['x'] + card['width'], 680 - 16, delta=1)
        self.assertAlmostEqual(card['y'] + card['height'], 460 - 96, delta=1)

    def test_recommendation_preview_is_ignored(self):
        self.open()
        self.js("fixture.v.parentNode.classList.add('bili-video-card')")
        self.at(135)
        self.assert_playback(135, [])
        self.js("""() => {
          const preview = fixture.v.parentNode;
          const main = preview.cloneNode();
          main.classList.remove('bili-video-card');
          main.append(fixture.v);
          preview.append(document.createElement('video'));
          document.body.append(main);
        }""")
        self.advance(800)
        self.assert_playback(231, [231])

    def test_stale_popup_cannot_clear_new_episode(self):
        self.open(marks={'ep:101': {'op': {'from': 4, 'to': 30}}})
        result = self.js("fixture.msg('clearMarks', {expectedKey:'ep:102'})")
        self.assertFalse(result['ok'])
        self.assertTrue(self.state()['hasMark'])

    def test_stale_panel_click_during_pushstate_preserves_other_episode(self):
        marks = {key: {'op': {'from': 12, 'to': 28}} for key in ['ep:101', 'ep:102']}
        self.open(marks=marks)
        self.js("history.pushState(null, '', 'ep102'); fixture.panel('del-op').click()")
        self.assertEqual(self.js('fixture.saved.marks'), marks)

    def test_shared_scope_must_be_confirmed_after_loading(self):
        marks = {key: {'op': {'from': 12, 'to': 28}} for key in ['ep:101', 'series:7']}
        self.open(hold=True, marks=marks)
        scope = self.state()['editScope']
        self.js('fixture.resume()')
        self.advance(400)
        result = self.js("scope => fixture.msg('clearMarks', {expectedKey:'ep:101',expectedScope:scope})", scope)
        self.assertFalse(result['ok'])
        self.js("fixture.panel('clear').click()")
        self.assertIn('确认清除本季', self.js("fixture.panel('clear').textContent"))
        self.assertEqual(self.js('fixture.saved.marks'), marks)
        self.advance(5500)
        self.js("fixture.panel('clear').click()")
        self.assertEqual(self.js('fixture.saved.marks'), marks)
        self.js("fixture.panel('clear').click()")
        self.assertEqual(self.js('fixture.saved.marks'), {})

    def prefetched(self):
        return self.js("fixture.messages.filter(m => m.cmd === 'prefetch')")

    def test_next_preview_near_end_only_and_stops_at_last_episode(self):
        self.open("ss7?ep_id=101&next_ep_id=102", settings={'autoSkip': False})
        self.assertEqual(self.state()['media']['key'], 'ep:101')
        self.at(1390)
        self.assertEqual(self.prefetched(), [])
        self.at(1420)
        self.at(1450)
        self.assertEqual(self.prefetched(), [{'cmd': 'prefetch', 'chapters': False,
            'media': {'kind': 'bangumi', 'type': 'ep', 'id': '102', 'page': 1}}])
        self.assertEqual(self.state()['media']['key'], 'ep:101')
        self.assert_playback(1450, [])
        self.js("history.pushState(null, '', '?epId=102')")
        self.advance(500)
        self.assertEqual(self.state()['media']['key'], 'ep:102')
        self.at(0)
        self.at(1480)
        self.assertEqual(len(self.prefetched()), 1)

    def test_prefetch_precedes_automatic_next_on_long_credits(self):
        self.open(settings={'edAction': 'next'})
        self.at(1320)
        self.assertEqual(self.prefetched(), [])
        self.at(1326)
        self.assertEqual(len(self.prefetched()), 1)
        self.assert_playback(1326, [])

    def test_next_preview_respects_late_hint_and_switch(self):
        self.open(settings={'prefetchNext': False})
        self.at(1450)
        self.assertEqual(self.prefetched(), [])
        self.js("history.replaceState(null, '', '?next_ep_id=103')")
        self.js("chrome.storage.sync.set({prefetchNext: true})")
        self.advance(500)
        self.assertEqual(self.prefetched(), [])
        self.js("history.replaceState(null, '', '?nextEpId=102')")
        self.advance(500)
        self.assertEqual(len(self.prefetched()), 1)

    def test_next_preview_waits_for_valid_playback(self):
        self.open()
        self.js("fixture.v.paused = true")
        self.at(1470)
        self.js("fixture.v.paused = false; fixture.v.duration = 1480")
        self.advance(500)
        self.js("fixture.msg('toggleDisabled'); fixture.v.duration = 1500")
        self.advance(500)
        self.assertEqual(self.prefetched(), [])
        self.js("fixture.msg('toggleDisabled')")
        self.advance(500)
        self.assertEqual(len(self.prefetched()), 1)

    def test_verified_multipage_rules_merge_and_prefetch(self):
        self.open(VIDEO, multi=True, settings={'ugcChapters': 'off', 'autoSkip': False},
                  marks={'ugc:BV1Qx411V7qS': {'ed': {'from': 1460, 'to': 1490}}})
        self.assertEqual(self.state()['seriesLabel'], '本投稿')
        self.js("fixture.markOp()")
        self.js("fixture.msg('applyToSeries')")
        self.assertEqual(sorted(self.js("fixture.saved.marks['ugc:BV1Qx411V7qS']")), ['ed', 'op'])
        self.at(1470)
        self.assertEqual(self.prefetched(), [{'cmd': 'prefetch', 'chapters': False,
            'media': {'kind': 'video', 'id': 'BV1Qx411V7qS', 'page': 2}}])
        self.js("history.pushState(null, '', '?p=2')")
        self.at(0)
        self.assertTrue(self.state()['hasSeries'])
        self.assertFalse(self.state()['hasMark'])
        self.assertCountEqual(self.ranges(), [('op', 11, 35), ('ed', 1460, 1490)])
        self.js("fixture.msg('clearMarks')")
        self.assertEqual(self.ranges(), [])
        self.assertEqual(list(self.js("fixture.saved.marks")), ['v:bv1qx411v7qs:p1'])
        self.assertNotIn('/x/player/v2', self.js('fixture.requests'))

    def test_default_chapters_suggest_only(self):
        self.open(VIDEO)
        self.at(12)
        self.assertCountEqual(self.ranges(), [('op', 10, 50), ('ed', 1430, 1500)])
        self.assert_playback(12, [])
        self.js("fixture.msg('skip', {type: 'op'})")
        self.advance(1000)
        self.assert_playback(50, [50])

    def test_chapters_disabled(self):
        self.open(VIDEO, settings={'ugcChapters': 'off'})
        self.at(12)
        self.assertNotIn('/x/player/v2', self.js('fixture.requests'))
        self.assertEqual(self.ranges(), [])
        self.assert_playback(12, [])

    def test_chapters_auto(self):
        self.open(VIDEO, settings={'ugcChapters': 'auto'})
        self.at(12)
        self.assert_playback(50, [50])

    def test_undo_auto_seek_returns_once(self):
        self.open()
        self.at(136.25)
        self.assertTrue(self.js("fixture.panel('undo').getBoundingClientRect().width > 0"))
        self.advance(6800)
        self.js("fixture.panel('undo').click()")
        self.advance(500)
        self.assertTrue(self.js("fixture.panel('undo').hidden"))
        self.assert_playback(136.25, [231, 136.25])
        self.js("fixture.panel('skip-op').click()")
        self.assert_playback(231, [231, 136.25, 231])
        self.assertTrue(self.js("fixture.panel('undo').hidden"))

    def test_undo_expires_and_drag_cancels(self):
        self.open()
        self.at(133)
        self.advance(8100)
        self.assertTrue(self.js("fixture.panel('undo').hidden"))
        self.at(1341)
        self.assertFalse(self.js("fixture.panel('undo').hidden"))
        self.js("fixture.drag(1444)")
        self.assertTrue(self.js("fixture.panel('undo').hidden"))
        self.js("fixture.panel('undo').click()")
        self.assert_playback(1444, [231, 1429])

    def test_undo_honors_disabled_toasts(self):
        self.open(settings={'showToast': False})
        self.at(133)
        self.assertTrue(self.js("fixture.panel('undo').hidden"))
        self.assert_playback(231, [231])

    def test_normal_op_and_ed(self):
        self.open()
        self.at(133)
        self.assert_playback(231, [231])
        self.at(1341, 2200)
        self.assert_playback(1429, [231, 1429])

    def test_pause_ed(self):
        self.open(settings={'edAction': 'pause'})
        self.at(1341, 1200)
        self.assertTrue(self.js('fixture.v.paused'))
        self.assert_playback(1341, [])

    def test_player_missing_uses_native_seek(self):
        self.open()
        self.js('delete window.player')
        self.at(133, 1200)
        self.assert_playback(231, [])

    def test_disabled(self):
        self.open(settings={'enabled': False})
        self.at(133, 2000)
        self.assert_playback(133, [])

    def test_disable_blocks_auto_skip_while_background_saves(self):
        self.open(holdPreference=True)
        self.at(1339.9)
        self.js("fixture.writing = fixture.msgAsync('toggleDisabled'); void 0")
        self.at(1340.05)
        self.assert_playback(1340.05, [])
        self.assertTrue(self.state()['disabled'])
        self.js("fixture.finishPreference()")
        self.assertTrue(self.js("fixture.writing")['ok'])
        self.assertTrue(self.js("fixture.saved.disabled['ep:101']"))
        self.assert_playback(1340.05, [])

    def test_disable_returns_storage_error_and_recovers(self):
        self.open(preferenceError=True)
        result = self.js("fixture.msgAsync('toggleDisabled')")
        self.assertFalse(result['ok'])
        self.assertIn('模拟保存失败', result['error'])
        self.assertFalse(self.state()['disabled'])
        self.at(1341)
        self.assert_playback(1429, [1429])

    def test_manual_skip_with_auto_off(self):
        self.open(settings={'autoSkip': False})
        self.at(133)
        self.assert_playback(133, [])
        self.js("fixture.msg('skip', {type: 'op'})")
        self.advance(1000)
        self.assert_playback(231, [231])

    def test_late_response_does_not_replace_new_episode(self):
        self.open(hold=True)
        self.js("history.pushState({}, '', '/bangumi/play/ep102')")
        self.advance(1250)
        self.assertEqual(self.state()['media']['key'], 'ep:102')
        self.assertFalse(self.state()['loading'])
        self.js('fixture.resume()')
        self.at(133)
        self.assertEqual(self.ranges(), [])
        self.assert_playback(133, [])

    def test_new_url_must_not_skip_the_old_video(self):
        self.open('ep102')
        self.at(1341)
        self.js("history.pushState({}, '', '/bangumi/play/ep101')")
        self.advance(1200)
        self.assertIn(('ed', 1340, 1429), self.ranges())
        self.assert_playback(1341, [])
        self.js("fixture.v.dispatchEvent(new Event('seeked'))")
        self.advance(350)
        self.assert_playback(1341, [])
        self.at(133)
        self.assert_playback(231, [231])

    def test_new_source_before_url_cannot_apply_old_marks(self):
        self.open('ep102', src='blob:first', marks={'ep:102': {'op': {'from': 10, 'to': 60}}})
        self.at(1400)
        self.js("""fixture.v.currentSrc = 'blob:second'; fixture.v.currentTime = 11;
                   fixture.v.dispatchEvent(new Event('loadedmetadata'))""")
        self.advance(300)
        self.assert_playback(11, [])
        self.js("history.pushState({}, '', '/bangumi/play/ep101')")
        self.advance(800)
        self.assertEqual(self.state()['waiting'], '')
        self.at(133)
        self.assert_playback(231, [231])

    def test_quality_switch_does_not_permanently_suspend_skipping(self):
        self.open(src='blob:first')
        self.at(131)
        self.js("fixture.v.currentSrc = 'blob:new-quality'")
        self.at(133, 1250)
        self.assert_playback(231, [231])

    def test_resume_event_can_be_first_signal_of_navigation(self):
        self.open('ep102')
        self.at(1400)
        # 复用一个 video，加载新一集并恢复进度时，地址轮询尚未执行。
        self.js("""history.pushState({}, '', '/bangumi/play/ep101');
                   fixture.v.currentTime = 133;
                   fixture.v.dispatchEvent(new Event('loadedmetadata'))""")
        self.advance(1500)
        self.assertEqual(self.state()['media']['key'], 'ep:101')
        self.assert_playback(231, [231])

    def test_no_retry_into_next_episode(self):
        self.open()
        self.at(1341, 750)
        self.assert_playback(1429, [1429])
        self.js("history.pushState({}, '', '/bangumi/play/ep102'); fixture.v.currentTime = 0")
        self.advance(2200)
        self.assertEqual(self.state()['media']['key'], 'ep:102')
        self.assert_playback(0, [1429])

    def test_no_retry_on_replaced_video(self):
        self.open(swallowFirst=True)
        self.at(1341, 300)
        self.js('fixture.replaceVideo()')
        self.advance(2200)
        self.assert_playback(0, [1429])

    def test_disable_cancels_retry(self):
        self.open(swallowFirst=True)
        self.at(1341, 300)
        self.js("fixture.msg('toggleDisabled'); fixture.v.currentTime = 0")
        self.advance(2200)
        self.assertTrue(self.state()['disabled'])
        self.assert_playback(0, [1429])

    def test_swallowed_seek_recovers(self):
        self.open(swallowFirst=True)
        self.at(1341, 2500)
        self.assert_playback(1429, [1429])  # 原生兜底无需重复调用播放器

    def test_manual_drag_cancels_retry(self):
        self.open(swallowFirst=True)
        self.at(1341, 300)
        # 仍在 ED 内，且变化量和正常播放相符，只有 seeking 能区分这次手动拖动。
        self.js('fixture.drag(1341.5)')
        self.advance(2200)
        self.assert_playback(1341.5, [1429])

    def test_drag_back_to_handled_op_does_not_skip_again(self):
        self.open()
        self.at(133)
        self.assert_playback(231, [231])
        self.js('fixture.drag(151)')
        self.advance(1500)
        self.assert_playback(151, [231])

    def test_paused_drag_into_op_waits_for_playback(self):
        self.open()
        self.js('fixture.v.paused = true; fixture.drag(147)')
        self.advance(1500)
        self.assert_playback(147, [])
        self.js("fixture.v.paused = false; fixture.v.dispatchEvent(new Event('playing'))")
        self.advance(500)
        self.assert_playback(231, [231])

    def test_marking_protects_drag_into_op(self):
        self.open()
        self.js("fixture.v.currentTime = 125; fixture.opPoint('from'); fixture.drag(148)")
        self.advance(1500)
        self.assert_playback(148, [])
        self.js("fixture.opPoint('to')")
        self.advance(500)
        self.assertIn(('op', 125, 148), self.ranges())
        self.assert_playback(148, [])

    def test_fixed_op_waits_for_recognition(self):
        self.open(hold=True, settings={'fixedOpSec': 90})
        self.advance(750)
        self.assertTrue(self.state()['loading'])
        self.assert_playback(0, [])
        self.js('fixture.resume()')
        self.assertFalse(self.state()['loading'])
        self.at(133)
        self.assert_playback(231, [231])

    def test_official_preference_prevents_early_manual_skip(self):
        self.open(hold=True, settings={'preferManual': False},
                  marks={'ep:101': {'op': {'from': 0, 'to': 90}}})
        self.advance(800)
        self.assert_playback(0, [])
        self.js('fixture.resume()')
        self.at(133)
        self.assert_playback(231, [231])

    def test_fixed_op_waits_for_video_metadata(self):
        self.open(VIDEO, hold=True, settings={'ugcChapters': 'off', 'fixedOpSec': 90})
        self.advance(750)
        self.assertTrue(self.state()['loading'])
        self.assert_playback(0, [])
        self.js('fixture.resume()')
        self.advance(1000)
        self.assert_playback(90, [90])

    def test_missing_episode_does_not_use_first(self):
        self.open('ep999')
        self.at(133, 1200)
        self.assertFalse(self.state()['loading'])
        self.assertEqual(self.ranges(), [])
        self.assert_playback(133, [])

    def test_season_page_marks_only_resolved_episode(self):
        self.open('ss7?p=1')
        self.js('fixture.markOp()')
        self.assertEqual(self.js('Object.keys(fixture.saved.marks)'), ['ep:101'])
        self.assertIn(('op', 11, 35), self.ranges())
        self.js("history.pushState({}, '', '?p=2')")
        self.advance(1200)
        state = self.state()
        self.assertEqual(state['media']['page'], 2)
        self.assertEqual(state['media']['key'], 'ep:102')
        self.assertFalse(state['hasMark'])
        self.assertEqual(self.ranges(), [])

    def test_season_rule_requires_explicit_action(self):
        self.open('ss7?p=1')
        self.js("fixture.markOp()")
        self.js("fixture.panel('series').click()")
        self.assertCountEqual(self.js('Object.keys(fixture.saved.marks)'), ['ep:101', 'series:7'])
        self.js("history.pushState({}, '', '?p=2')")
        self.advance(1200)
        self.assertEqual(self.state()['media']['key'], 'ep:102')
        self.assertEqual(self.ranges(), [('op', 11, 35)])
        self.assertEqual(self.state()['segments'][0]['src'], 'series')

    def test_legacy_ambiguous_mark_does_not_apply_to_all(self):
        original = {'ss:7': {'op': {'from': 11, 'to': 35}}}
        self.open('ss7?p=2', marks=original)
        self.at(12)
        self.assertEqual(self.state()['media']['key'], 'ep:102')
        self.assertEqual(self.js('fixture.saved.marks'), original)
        self.assert_playback(12, [])

    def test_unresolved_season_cannot_save_marks(self):
        self.open('ss7?p=1', hold=True)
        self.assertTrue(self.state()['loading'])
        self.js('fixture.markOp()')
        self.assertEqual(self.js('fixture.saved.marks'), {})

    def test_rescan_bypasses_failed_fallback_cache(self):
        self.open(empty=True, offline=True, clips=[ED])
        requests = self.js('fixture.requests')
        self.assertTrue(any(s.endswith('/playurl') for s in requests))
        self.assertEqual(self.ranges(), [])
        self.js("fixture.offline = false; fixture.msg('rescan')")
        self.advance(250)
        self.assertGreater(self.js('fixture.requests.length'), len(requests))
        self.assertTrue(self.js('fixture.lookups.at(-1).force'))
        self.assertEqual(self.ranges(), [('ed', 1340, 1429)])

    def test_rescan_refetches_successfully_cached_data(self):
        self.open()
        initial = self.js('fixture.requests.length')
        self.assertIn(('op', 132, 231), self.ranges())
        self.js("fixture.msg('rescan')")
        self.advance(250)
        self.assertGreater(self.js('fixture.requests.length'), initial)
        self.assertIn(('op', 132, 231), self.ranges())

    def test_fallback_fills_only_missing_ed(self):
        self.open(onlyOp=True, clips=[ED, {'clipType': 'CLIP_TYPE_OP', 'start': 0, 'end': 88}])
        self.assertCountEqual(self.ranges(), [('op', 132, 231), ('ed', 1340, 1429)])

    def test_no_next_control_never_reports_success(self):
        self.open(settings={'edAction': 'next'})
        self.at(1341, 4200)
        self.assertEqual(self.state()['media']['key'], 'ep:101')
        self.assertNotIn('已切到下一集', self.toasts())
        self.assertIn('无法切换下一集', self.toasts())

    def next_accepted(self):
        self.open(settings={'edAction': 'next'})
        self.js('() => {fixture.attempts = 0; player.next = () => ++fixture.attempts}')

    def test_next_times_out_without_navigation(self):
        self.next_accepted()
        self.at(1341, 5500)
        self.assertEqual(self.js('fixture.attempts'), 1)
        self.assertNotIn('已切到下一集', self.toasts())
        self.assertIn('未确认切集', self.toasts())

    def test_url_change_alone_does_not_confirm_next(self):
        self.next_accepted()
        self.at(1341, 600)
        self.js("history.pushState({}, '', '/bangumi/play/ep102')")
        self.advance(4500)
        self.assertEqual(self.state()['media']['key'], 'ep:102')
        self.assertNotIn('已切到下一集', self.toasts())
        self.assertIn('未确认切集', self.toasts())
        self.assert_playback(1341, [])

    def test_next_delayed_progress_reset_confirms_once(self):
        self.next_accepted()
        self.at(1341, 600)
        self.js("history.pushState({}, '', '/bangumi/play/ep102')")
        self.advance(650)
        self.assertNotIn('已切到下一集', self.toasts())
        self.at(0, 1200)
        self.assertEqual(self.toasts().count('已切到下一集'), 1)
        self.assertEqual(self.js('fixture.attempts'), 1)

    def test_next_source_before_slow_url_confirms_once(self):
        self.open(src='blob:first', settings={'edAction': 'next'})
        self.js('() => {fixture.attempts = 0; player.next = () => ++fixture.attempts}')
        self.at(1341, 600)
        self.js("""fixture.v.currentSrc = 'blob:second'; fixture.v.currentTime = 133;
                   fixture.v.dispatchEvent(new Event('loadedmetadata'))""")
        self.advance(950)
        self.assert_playback(133, [])
        self.assertNotIn('已切到下一集', self.toasts())
        self.js("history.pushState({}, '', '/bangumi/play/ep102')")
        self.advance(1250)
        self.assertEqual(self.toasts().count('已切到下一集'), 1)
        self.assertEqual(self.js('fixture.attempts'), 1)
        self.assertEqual(self.state()['waiting'], '')
        self.assert_playback(133, [])

    def test_next_waits_for_navigation(self):
        self.next_accepted()
        self.at(1341, 600)
        self.assertEqual(self.js('fixture.attempts'), 1)
        self.assertNotIn('已切到下一集', self.toasts())
        self.js("history.pushState({}, '', '/bangumi/play/ep102'); fixture.v.currentTime = 0")
        self.advance(1500)
        self.assertEqual(self.state()['media']['key'], 'ep:102')
        self.assertIn('已切到下一集', self.toasts())
        self.assertEqual(self.js('fixture.attempts'), 1)


if __name__ == '__main__':
    if '--edge' in sys.argv:
        Playback.channel = 'msedge'
        sys.argv.remove('--edge')
    unittest.main()
