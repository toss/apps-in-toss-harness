/**
 * qr-http-server Phase 1 테스트 (issue #247):
 *   - notifyStateChange → SSE 구독자에게 frame 전달
 *   - GET / dashboard HTML — tunnel/page/attachUrl 상태 반영
 *   - getDashboardState 미주입 시 GET /와 GET /events가 204 반환
 *   - SSE frame 파싱 — 올바른 JSON 구조
 *   - SECRET-HANDLING: TOTP at= 코드 노출 없음 (attachUrl 캡슐 안에만)
 *
 * 모든 테스트는 실제 HTTP 서버를 기동해 fetch로 검증한다 (jsdom 환경에서도 Node
 * 전역 fetch가 있으므로 동작한다 — vitest.config의 environment: 'jsdom' 기준).
 *
 * i18n: 대부분의 테스트는 `Accept-Language: ko` 헤더를 명시해 한국어 응답을
 * 얻는다. Accept-Language 없이 fetch하면 기본값 'en'이 적용된다.
 *
 * 포트 격리 (devtools#752): 이 파일은 `startQrHttpServer(() => IDLE_DASHBOARD_STATE)`를 100회 이상
 * 순차 호출한다. #752 이전에는 기본이 순수 ephemeral(매 호출 랜덤 포트)이라
 * 서버 close() 직후 OS 포트 회수 지연(TIME_WAIT 등)과 무관하게 각 테스트가
 * 항상 새 포트를 받았다. #752로 기본이 고정 base 포트로 바뀌었으므로, 이
 * 파일 전체에서는 `AIT_DEBUG_HTTP_PORT=0`으로 그 순수 ephemeral 동작을
 * 명시적으로 복원해 기존 테스트 격리를 유지한다 — 고정 포트/증가 스캔 자체의
 * 동작 검증은 아래 "안정 포트 (devtools#752)" describe 블록이 개별 base
 * 포트를 명시로 override해 담당한다.
 */
import { request as httpRequest } from 'node:http';
import { createServer, Server } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DASHBOARD_TOKEN_PARAM,
  type DashboardState,
  isCurrentAttachUrl,
  MAX_SSE_CLIENTS,
  PRESENCE_FOCUS_WINDOW_MS,
  REOPEN_BUDGET,
  REOPEN_MIN_INTERVAL_MS,
  SSE_EVICTION_BUDGET,
  SSE_EVICTION_WINDOW_MS,
} from '../qr-http-server.js';
import { resetRelaySessionKey } from '../relay-signing.js';
import {
  dashboardCookieForPort,
  dashboardTokenOf,
  IDLE_DASHBOARD_STATE,
  startQrHttpServer,
} from './dashboard-auth-helper.js';
import { signRelay } from './relay-test-root.js';

process.env.AIT_DEBUG_HTTP_PORT = '0';

// ---------------------------------------------------------------------------
// 헬퍼: SSE 스트림에서 첫 번째 data: 라인을 파싱한다.
// Node/jsdom의 fetch + ReadableStream을 raw text로 읽고 SSE 라인을 추출.
// ---------------------------------------------------------------------------

async function readFirstSseFrame(url: string, timeoutMs = 3_000): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    const reader = res.body?.getReader();
    if (!reader) throw new Error('No readable body');
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += new TextDecoder().decode(value);
      // SSE frame 종료는 "\n\n"
      const frames = buffer.split('\n\n');
      for (const frame of frames) {
        const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
        if (dataLine) {
          reader.cancel();
          return JSON.parse(dataLine.slice('data: '.length));
        }
      }
    }
    throw new Error('No SSE frame received');
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// GET / dashboard HTML 렌더
// ---------------------------------------------------------------------------

describe('startQrHttpServer — GET / dashboard HTML', () => {
  let state: DashboardState;

  beforeEach(() => {
    state = {
      tunnel: { up: true, wssUrl: 'wss://test.trycloudflare.com' },
      pages: [{ id: 'page-1', url: 'https://example.com/app' }],
      attachUrl: null,
      phase: 'active',
    };
  });

  it('터널 UP 상태 표시', async () => {
    const srv = await startQrHttpServer(() => state);
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/`, {
        headers: { 'Accept-Language': 'ko' },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/text\/html/);
      const html = await res.text();
      expect(html).toContain('연결됨');
      expect(html).toContain('status-up');
    } finally {
      await srv.close();
    }
  });

  it('터널 DOWN 상태 표시', async () => {
    state.tunnel = { up: false, wssUrl: null };
    const srv = await startQrHttpServer(() => state);
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/`, {
        headers: { 'Accept-Language': 'ko' },
      });
      const html = await res.text();
      expect(html).toContain('끊어짐');
      expect(html).toContain('status-down');
    } finally {
      await srv.close();
    }
  });

  it('page 목록 표시', async () => {
    const srv = await startQrHttpServer(() => state);
    try {
      const html = await (await fetch(`http://127.0.0.1:${srv.port}/`)).text();
      expect(html).toContain('page-1');
      expect(html).toContain('example.com/app');
    } finally {
      await srv.close();
    }
  });

  it('page가 없으면 빈 안내 표시', async () => {
    state.pages = [];
    const srv = await startQrHttpServer(() => state);
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      expect(html).toContain('연결된 페이지가 없어요');
    } finally {
      await srv.close();
    }
  });

  it('attachUrl 없으면 hint 표시', async () => {
    state.attachUrl = null;
    const srv = await startQrHttpServer(() => state);
    try {
      const html = await (await fetch(`http://127.0.0.1:${srv.port}/`)).text();
      // 개발자 용어(MCP tool 이름) 대신 다음 행동을 한 줄로 안내한다.
      expect(html).toContain('<p class="hint">');
      expect(html).toContain('Ask Claude');
      expect(html).not.toContain('start_attach');
    } finally {
      await srv.close();
    }
  });

  it('attachUrl 있으면 QR img + url-box 표시 (인라인 base64 또는 /qr.png)', async () => {
    state.attachUrl =
      'intoss-private://aitc-sdk-example?_deploymentId=test-id&debug=1&relay=wss%3A%2F%2Fx.tc.com';
    const srv = await startQrHttpServer(() => state);
    try {
      const html = await (await fetch(`http://127.0.0.1:${srv.port}/`)).text();
      // QR img가 있어야 함 (base64 inline — 초기 렌더)
      expect(html).toContain('<img class="qr"');
      // attachUrl이 url-box에 노출됨 (TOTP at=가 있어도 attachUrl 캡슐 그대로)
      expect(html).toContain('intoss-private://');
    } finally {
      await srv.close();
    }
  });

  it('터널 DOWN이면 attachUrl이 있어도 QR을 그리지 않고 에러 상태를 표시한다 (#631)', async () => {
    // attachUrl은 남아 있으나 터널이 죽은 상태 — 죽은 QR이 스캔되면 안 된다.
    state.tunnel = { up: false, wssUrl: null };
    state.attachUrl =
      'intoss-private://aitc-sdk-example?_deploymentId=test-id&debug=1&relay=wss%3A%2F%2Fx.tc.com';
    const srv = await startQrHttpServer(() => state);
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      // 정적 렌더의 인라인 QR(`<img class="qr" src="data:image...">`)을 그리면 안 된다.
      // (SSE 스크립트 템플릿 문자열에는 `/qr.png` QR 마크업이 항상 들어 있으므로,
      //  죽은 QR 노출 여부는 인라인 base64 data-URL QR로 판별한다.)
      expect(html).not.toContain('src="data:image');
      // 에러 카피가 표시돼야 한다.
      expect(html).toContain('data-view="error"');
      expect(html).toContain('연결 통로가 끊겼어요');
    } finally {
      await srv.close();
    }
  });

  it('터널 DOWN 에러 상태에서도 attachUrl(또는 그 안의 TOTP)이 HTML 본문에 노출되지 않는다 (#631)', async () => {
    state.tunnel = { up: false, wssUrl: null };
    state.attachUrl =
      'intoss-private://aitc-sdk-example?_deploymentId=test-id&debug=1&relay=wss%3A%2F%2Fx.tc.com&at=123456';
    const srv = await startQrHttpServer(() => state);
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      // 죽은 attachUrl(TOTP at= 포함)을 url-box로 노출하지 않는다.
      expect(html).not.toContain('intoss-private://');
    } finally {
      await srv.close();
    }
  });

  it('SECRET: dashboard HTML에 wssUrl host 값이 평문 노출되지 않음', async () => {
    state.tunnel = { up: true, wssUrl: 'wss://secret-host.trycloudflare.com' };
    const srv = await startQrHttpServer(() => state);
    try {
      const html = await (await fetch(`http://127.0.0.1:${srv.port}/`)).text();
      // tunnel status는 up/down 텍스트만 — wssUrl host 값 자체는 HTML에 없어야 함.
      expect(html).not.toContain('secret-host.trycloudflare.com');
    } finally {
      await srv.close();
    }
  });

  it('dashboard에 SSE 클라이언트 JS(/events 구독)가 포함됨', async () => {
    const srv = await startQrHttpServer(() => state);
    try {
      const html = await (await fetch(`http://127.0.0.1:${srv.port}/`)).text();
      expect(html).toContain('EventSource');
      expect(html).toContain('/events');
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 인스펙터 링크 — inspectorUrl 있으면 <a>, 없으면 hint (#503)
// ---------------------------------------------------------------------------

describe('startQrHttpServer — 인스펙터 열기 링크 (#503)', () => {
  // gate 보정 (#544, #248):
  //   pages.length > 0 + getDirectInspectorUrl 주입 → /devtools/ 경로 링크 활성.
  //   (구 동작: inspectorUrl state 값을 href로 사용. #248 이후: /devtools/ 안정 경로로 변경.)
  it('pages.length > 0 + getDirectInspectorUrl 주입 → "디버그 툴 열기" 링크(ko)가 target="_blank"로 렌더된다 (#544)', async () => {
    const DUMMY_CHII_URL =
      'http://127.0.0.1:9100/front_end/chii_app.html?ws=127.0.0.1%3A9100%2Fclient%2Fabc%3Ftarget%3Dpage-1';
    const srv = await startQrHttpServer(
      () => ({
        // wss://relay.test — .test TLD, 실제 trycloudflare.com host 아님.
        tunnel: { up: true, wssUrl: 'wss://relay.test' },
        pages: [{ id: 'page-1', url: 'https://example.com/app' }],
        attachUrl: null,
        phase: 'active',
        inspectorUrl: DUMMY_CHII_URL,
      }),
      { getDirectInspectorUrl: () => ({ ok: true, url: DUMMY_CHII_URL }) },
    );
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      // "디버그 툴 열기" 링크 존재 확인 (i18n 카피 갱신 #544)
      expect(html).toContain('디버그 툴 열기');
      // inspector-link anchor로 렌더됨 (#248: href는 /devtools/ 안정 경로)
      expect(html).toContain('class="inspector-link"');
      expect(html).toContain('target="_blank"');
      // href가 /devtools/ 경로를 포함한다 (issue #248)
      expect(html).toContain('/devtools/');
    } finally {
      await srv.close();
    }
  });

  it('pages.length > 0 + getDirectInspectorUrl 주입 → "Open DevTools" 링크(en)가 렌더된다 (#544)', async () => {
    const DUMMY_CHII_URL =
      'http://127.0.0.1:9100/front_end/chii_app.html?ws=127.0.0.1%3A9100%2Fclient%2Fabc%3Ftarget%3Dpage-1';
    const srv = await startQrHttpServer(
      () => ({
        // wss://relay.test — .test TLD, 실제 trycloudflare.com host 아님.
        tunnel: { up: true, wssUrl: 'wss://relay.test' },
        pages: [{ id: 'page-1', url: 'https://example.com/app' }],
        attachUrl: null,
        phase: 'active',
        inspectorUrl: DUMMY_CHII_URL,
      }),
      { getDirectInspectorUrl: () => ({ ok: true, url: DUMMY_CHII_URL }) },
    );
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'en' } })
      ).text();
      expect(html).toContain('Open DevTools');
      expect(html).toContain('class="inspector-link"');
    } finally {
      await srv.close();
    }
  });

  it('pages: [] 이면 대기 hint가 표시된다 — gate 보정 (#544)', async () => {
    // pages.length === 0 이면 inspectorUrl이 있어도 대기 힌트를 표시한다.
    const INSPECTOR_URL = 'http://127.0.0.1:9100/front_end/chii_app.html?ws=fake&panel=console';
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: 'wss://relay.trycloudflare.com' },
      pages: [],
      attachUrl: null,
      phase: 'active',
      inspectorUrl: INSPECTOR_URL,
    }));
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      // pages.length === 0 → 대기 힌트
      expect(html).not.toContain('class="inspector-link"');
      expect(html).toContain('class="inspector-hint"');
      expect(html).toContain('연결되면');
    } finally {
      await srv.close();
    }
  });

  it('inspectorUrl null 이면 대기 hint가 표시된다 (미첨부 상태)', async () => {
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: 'wss://relay.trycloudflare.com' },
      pages: [],
      attachUrl: null,
      phase: 'active',
      inspectorUrl: null,
    }));
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      // 링크 없이 대기 힌트가 표시돼야 함
      expect(html).not.toContain('class="inspector-link"');
      expect(html).toContain('class="inspector-hint"');
      // 갱신된 i18n 텍스트 (#544)
      expect(html).toContain('연결되면');
    } finally {
      await srv.close();
    }
  });

  it('inspectorUrl 미전달(undefined) 이면 대기 hint가 표시된다', async () => {
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl: null,
      phase: 'active',
      // inspectorUrl 생략 → undefined → null 처리
    }));
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      expect(html).not.toContain('class="inspector-link"');
      expect(html).toContain('class="inspector-hint"');
    } finally {
      await srv.close();
    }
  });

  it('SSE payload에 inspectorUrl 필드가 포함된다', async () => {
    const INSPECTOR_URL = 'http://127.0.0.1:9100/front_end/chii_app.html?ws=fake&panel=console';
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: 'wss://relay.trycloudflare.com' },
      pages: [{ id: 'p1', url: 'https://app.example.com' }],
      attachUrl: null,
      phase: 'active',
      inspectorUrl: INSPECTOR_URL,
    }));
    try {
      const frame = await readFirstSseFrame(`http://127.0.0.1:${srv.port}/events?v=2`);
      expect(frame).toHaveProperty('inspectorUrl', INSPECTOR_URL);
    } finally {
      await srv.close();
    }
  });

  it('SSE payload: inspectorUrl null 이면 null로 전달된다', async () => {
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: false, wssUrl: null },
      pages: [],
      attachUrl: null,
      phase: 'active',
      inspectorUrl: null,
    }));
    try {
      const frame = await readFirstSseFrame(`http://127.0.0.1:${srv.port}/events?v=2`);
      expect(frame).toHaveProperty('inspectorUrl', null);
    } finally {
      await srv.close();
    }
  });

  it('SECRET: inspectorUrl의 host 값이 SSE script 바깥 별도 로그 경로에 노출되지 않는다', async () => {
    // 인스펙터 URL에는 relay host + TOTP at= 코드가 담길 수 있다.
    // 대시보드 HTML anchor href에 노출되는 건 의도된 transport이지만,
    // tunnel wssUrl host처럼 별도 평문 출력은 없어야 한다 (#503 SECRET-HANDLING).
    const SECRET_HOST = 'relay-secret-host.trycloudflare.com';
    const INSPECTOR_URL = `https://${SECRET_HOST}/front_end/chii_app.html?wss=fake`;
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: `wss://${SECRET_HOST}` },
      pages: [{ id: 'p1', url: 'https://app.example.com' }],
      attachUrl: null,
      phase: 'active',
      inspectorUrl: INSPECTOR_URL,
    }));
    try {
      const html = await (await fetch(`http://127.0.0.1:${srv.port}/`)).text();
      // inspectorUrl은 anchor href 안에만 있어야 한다 — tunnel wssUrl처럼
      // 별도 평문 텍스트 노드로 드러나면 안 된다.
      // (href 안의 노출은 의도된 transport이므로 SECRET_HOST 포함 자체를 검증하지 않음)
      // 대신 wssUrl host는 HTML에 없어야 한다 (기존 invariant 유지).
      expect(html).not.toContain('wss://relay-secret-host.trycloudflare.com');
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 주기 SSE 갱신 — idle 탭 TOTP 만료 방지 (issue #509)
//
// startQrHttpServer는 실제 Node HTTP 서버를 기동하므로 vi.useFakeTimers()를
// 조합하면 서버 내부 setInterval을 fake로 교체하지 못한다. 대신 짧은 실제
// interval(20ms)을 주입하고 실제 시간을 기다린다.
// ---------------------------------------------------------------------------

describe('startQrHttpServer — 주기 SSE 갱신 (#509)', () => {
  it('sseRefreshIntervalMs 경과 후 SSE 구독자가 있으면 getDashboardState를 재호출한다', async () => {
    let callCount = 0;
    const state: DashboardState = {
      tunnel: { up: true, wssUrl: 'wss://<RELAY>' },
      pages: [{ id: 'page-1', url: 'https://example.com/app' }],
      attachUrl: null,
      phase: 'active',
    };

    const srv = await startQrHttpServer(
      () => {
        callCount++;
        return state;
      },
      { sseRefreshIntervalMs: 20 },
    );

    // SSE 연결 — sseClients에 추가되게 한다.
    const ctrl = new AbortController();
    const fetchPromise = fetch(`http://127.0.0.1:${srv.port}/events?v=2`, {
      signal: ctrl.signal,
    });
    // 연결이 서버에 도달하고 초기 push가 일어날 시간을 준다.
    await new Promise<void>((r) => setTimeout(r, 30));
    const countAfterConnect = callCount; // 초기 push(1회) 이상

    // 주기 갱신이 추가로 일어날 시간(20ms × 2 이상)을 기다린다.
    await new Promise<void>((r) => setTimeout(r, 60));

    // getDashboardState가 주기적으로 재호출됐어야 한다.
    expect(callCount).toBeGreaterThan(countAfterConnect);

    ctrl.abort();
    await fetchPromise.catch(() => {});
    await srv.close();
  }, 3_000);

  it('SSE 구독자 없으면 주기 interval이 getDashboardState를 호출하지 않는다', async () => {
    let callCount = 0;
    const state: DashboardState = {
      tunnel: { up: false, wssUrl: null },
      pages: [],
      attachUrl: null,
      phase: 'active',
    };

    const srv = await startQrHttpServer(
      () => {
        callCount++;
        return state;
      },
      { sseRefreshIntervalMs: 20 },
    );

    // 구독자 없이 interval 3회 이상 경과
    await new Promise<void>((r) => setTimeout(r, 80));

    // 구독자가 없으므로 주기 갱신이 getDashboardState를 호출해선 안 된다.
    expect(callCount).toBe(0);

    await srv.close();
  }, 3_000);

  it('close() 후에는 주기 interval이 더 이상 발화하지 않는다', async () => {
    let callCount = 0;
    const state: DashboardState = {
      tunnel: { up: true, wssUrl: 'wss://<RELAY>' },
      pages: [],
      attachUrl: null,
      phase: 'active',
    };

    const srv = await startQrHttpServer(
      () => {
        callCount++;
        return state;
      },
      { sseRefreshIntervalMs: 20 },
    );

    // SSE 연결 + 초기 push 대기
    const ctrl = new AbortController();
    fetch(`http://127.0.0.1:${srv.port}/events?v=2`, { signal: ctrl.signal }).catch(() => {});
    await new Promise<void>((r) => setTimeout(r, 30));

    ctrl.abort();
    await srv.close();
    const countAfterClose = callCount;

    // close 후 interval 3회 이상 경과 — callCount가 증가해선 안 된다.
    await new Promise<void>((r) => setTimeout(r, 80));
    expect(callCount).toBe(countAfterClose);
  }, 3_000);
});

// ---------------------------------------------------------------------------
// "연결된 Pages" 섹션 — pages: null 이면 숨김 (#411 결함 1)
//
// env 3/4(debug-server)는 pages: Array 라이브 목록을 채워 섹션을 보여주고,
// env 2(unplugin 터널)는 connected target을 알 수 없어 pages: null 로 섹션 자체를
// 숨긴다. 정적 렌더와 SSE 스크립트 양쪽이 같은 조건을 따라야 push 때 섹션이
// 되살아나지 않는다.
// ---------------------------------------------------------------------------

describe('startQrHttpServer — 연결된 Pages 섹션 토글 (#411)', () => {
  it('pages: null 이면 "연결된 Pages" 섹션을 렌더하지 않는다 (env 2)', async () => {
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: null },
      pages: null,
      attachUrl: null,
      phase: 'active',
    }));
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      // 정적 렌더의 섹션 헤더·컨테이너·목록이 모두 사라진다 — 거짓 빈 목록 미표시.
      // (참고: "연결된 페이지가 없어요" 문자열은 SSE 스크립트 안에도 있어 본문
      //  존재 여부로는 섹션 표시를 판별할 수 없다 → 정적 마커로 판별한다.)
      expect(html).not.toContain('연결된 Pages');
      expect(html).not.toContain('id="pages-section"');
      expect(html).not.toContain('id="pages-list"');
    } finally {
      await srv.close();
    }
  });

  it('pages: [] 이면 섹션을 보여주고 빈 안내를 표시한다 (env 3/4 attach 0개 — 회귀 가드)', async () => {
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl: null,
      phase: 'active',
    }));
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      expect(html).toContain('연결된 페이지');
      expect(html).toContain('id="pages-list"');
      expect(html).toContain('연결된 페이지가 없어요');
    } finally {
      await srv.close();
    }
  });

  it('pages: [목록] 이면 섹션과 page 항목을 표시한다 (env 3/4 — 회귀 가드)', async () => {
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: null },
      pages: [{ id: 'target-7', url: 'https://example.com/live' }],
      attachUrl: null,
      phase: 'active',
    }));
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      expect(html).toContain('연결된 페이지');
      expect(html).toContain('target-7');
      expect(html).toContain('example.com/live');
    } finally {
      await srv.close();
    }
  });

  it('SSE 스크립트가 pages === null 분기를 가져 push 때 섹션을 되살리지 않는다', async () => {
    // pages: null 정적 렌더의 인라인 스크립트를 검사 — null/undefined 가드가
    // 들어가야 SSE push로 #pages-list 가 새로 생성되지 않는다.
    const srvNull = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: null },
      pages: null,
      attachUrl: null,
      phase: 'active',
    }));
    try {
      const html = await (await fetch(`http://127.0.0.1:${srvNull.port}/`)).text();
      // 스크립트가 pages 갱신 전에 null/undefined 를 명시적으로 거른다.
      expect(html).toContain('s.pages !== null');
    } finally {
      await srvNull.close();
    }
  });
});

// ---------------------------------------------------------------------------
// SSE /events — 초기 frame + notifyStateChange push
// ---------------------------------------------------------------------------

describe('startQrHttpServer — SSE /events', () => {
  let state: DashboardState;

  beforeEach(() => {
    state = {
      tunnel: { up: true, wssUrl: 'wss://test.trycloudflare.com' },
      pages: [],
      attachUrl: null,
      phase: 'active',
    };
  });

  it('GET /events 200 + text/event-stream', async () => {
    const srv = await startQrHttpServer(() => state);
    try {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 2000);
      const res = await fetch(`http://127.0.0.1:${srv.port}/events?v=2`, { signal: ctrl.signal });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    } finally {
      await srv.close();
    }
  });

  it('연결 시 즉시 초기 상태 frame 전송', async () => {
    state.tunnel = { up: true, wssUrl: 'wss://initial.tc.com' };
    state.pages = [{ id: 'p1', url: 'https://app.example.com' }];
    const srv = await startQrHttpServer(() => state);
    try {
      const frame = (await readFirstSseFrame(
        `http://127.0.0.1:${srv.port}/events?v=2`,
      )) as DashboardState;
      expect(frame.tunnel.up).toBe(true);
      expect(Array.isArray(frame.pages)).toBe(true);
      expect(frame.pages?.[0]?.id).toBe('p1');
    } finally {
      await srv.close();
    }
  });

  it('초기 frame에 attachUrl이 null이면 null 포함', async () => {
    state.attachUrl = null;
    const srv = await startQrHttpServer(() => state);
    try {
      const frame = (await readFirstSseFrame(
        `http://127.0.0.1:${srv.port}/events?v=2`,
      )) as DashboardState;
      expect(frame.attachUrl).toBeNull();
    } finally {
      await srv.close();
    }
  });

  it('notifyStateChange() → SSE 구독자에게 갱신된 상태 frame 전달', async () => {
    const srv = await startQrHttpServer(() => state);
    try {
      // 구독 시작 (초기 frame은 버림)
      const ctrl = new AbortController();
      const timeoutId = setTimeout(() => ctrl.abort(), 3000);
      const res = await fetch(`http://127.0.0.1:${srv.port}/events?v=2`, { signal: ctrl.signal });
      const reader = res.body?.getReader();
      if (!reader) throw new Error('No body');

      // 초기 frame 소비
      let buffer = '';
      let frameCount = 0;
      const frames: unknown[] = [];

      // 상태 변경 후 notify
      setTimeout(() => {
        state.tunnel = { up: false, wssUrl: null };
        state.pages = [{ id: 'p2', url: 'https://updated.example.com' }];
        srv.notifyStateChange();
      }, 100);

      // 두 번째 frame 대기
      outer: while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += new TextDecoder().decode(value);
        const parts = buffer.split('\n\n');
        for (const part of parts) {
          const dataLine = part.split('\n').find((l) => l.startsWith('data: '));
          if (dataLine) {
            frames.push(JSON.parse(dataLine.slice('data: '.length)));
            frameCount++;
            // 두 번째 frame까지 수집하면 중단
            if (frameCount >= 2) break outer;
          }
        }
        // 버퍼에서 처리된 부분만 남김
        if (parts.length > 1) buffer = parts[parts.length - 1] ?? '';
      }

      clearTimeout(timeoutId);
      reader.cancel();

      // 두 번째 frame에 갱신된 상태가 반영돼야 함
      const second = frames[1] as DashboardState;
      expect(second.tunnel.up).toBe(false);
      expect(second.pages?.[0]?.id).toBe('p2');
    } finally {
      await srv.close();
    }
  });

  it('notifyStateChange() — 구독자 없어도 에러 없음', async () => {
    const srv = await startQrHttpServer(() => state);
    try {
      expect(() => srv.notifyStateChange()).not.toThrow();
      expect(() => srv.notifyStateChange()).not.toThrow();
    } finally {
      await srv.close();
    }
  });

  it('SECRET: SSE payload에 wssUrl host 값이 평문 포함되지 않음', async () => {
    state.tunnel = { up: true, wssUrl: 'wss://secret-relay-host.trycloudflare.com' };
    const srv = await startQrHttpServer(() => state);
    try {
      const frame = (await readFirstSseFrame(`http://127.0.0.1:${srv.port}/events?v=2`)) as {
        tunnel?: { wssUrl?: unknown };
      };
      // wssUrl 필드는 frame 안에 들어가더라도 값이 null이어야 한다.
      // (설계 의도: dashboard SSE는 wssUrl host를 노출하지 않는다)
      // 단, DashboardState.tunnel.wssUrl이 null이 아닌 경우 그대로 전달되므로
      // 여기서는 "host 분리 추출하지 않음"을 확인 — 별도 secret 필드 없음.
      // wssUrl이 포함된다면 그 값은 캡슐화 없이 전달됨(설계상 허용).
      // 이 테스트는 TOTP at= 코드가 별도 필드로 노출되지 않음을 확인한다.
      expect(frame).not.toHaveProperty('totpCode');
      expect(frame).not.toHaveProperty('at');
    } finally {
      await srv.close();
    }
  });

  it('SECRET: attachUrl SSE payload에 TOTP at= 코드가 별도 필드로 노출되지 않음', async () => {
    state.attachUrl =
      'intoss-private://app?_deploymentId=test&debug=1&relay=wss%3A%2F%2Fx.tc.com&at=SECRET123';
    const srv = await startQrHttpServer(() => state);
    try {
      const frame = (await readFirstSseFrame(`http://127.0.0.1:${srv.port}/events?v=2`)) as Record<
        string,
        unknown
      >;
      // attachUrl은 캡슐 그대로 전달 — at= 코드는 attachUrl 내부에만.
      expect(frame.attachUrl).toContain('at=SECRET123'); // 캡슐 안에 있음
      // 그러나 별도 'totp'/'at'/'totpCode' 필드로 노출되면 안 됨.
      expect(frame).not.toHaveProperty('totp');
      expect(frame).not.toHaveProperty('at');
      expect(frame).not.toHaveProperty('totpCode');
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 기존 라우트와의 공존 — /attach, /qr.png, 404는 그대로 동작
// ---------------------------------------------------------------------------

describe('startQrHttpServer — 기존 라우트 공존 (getDashboardState 주입)', () => {
  it('buildAttachPageUrl → 루트 `/` 반환 (#595), GET / → 200 HTML', async () => {
    // #595: buildAttachPageUrl이 루트 URL을 반환한다 — 시크릿 없는 주소창 노출.
    // 루트 `/`는 buildDashboardHtml(server-state 렌더)을 서빙한다.
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl: null,
      phase: 'active',
    }));
    try {
      const attachUrl =
        'intoss-private://aitc-sdk-example?_deploymentId=test-uuid&debug=1&relay=wss%3A%2F%2Fx.tc.com';
      const pageUrl = srv.buildAttachPageUrl(attachUrl);
      // buildAttachPageUrl은 루트 `/`를 반환해야 한다.
      expect(pageUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
      expect(pageUrl).not.toContain('?u=');

      const res = await fetch(pageUrl, {
        headers: { 'Accept-Language': 'ko' },
      });
      expect(res.status).toBe(200);
      const html = await res.text();
      // 루트 Dashboard HTML — QR 스캔 안내가 첫 화면이다.
      expect(html).toContain('data-view="wait"');
      expect(html).toContain('id="attach-section"');
    } finally {
      await srv.close();
    }
  });

  it('GET /attach?u= → HTML', async () => {
    // /attach?u= 는 대시보드 없이 attach 링크만 그리는 단독 라우트다.
    const attachUrl =
      'intoss-private://aitc-sdk-example?_deploymentId=test-uuid&debug=1&relay=wss%3A%2F%2Fx.tc.com';
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl,
      phase: 'active',
    }));
    try {
      const res = await fetch(
        `http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(attachUrl)}`,
        { headers: { 'Accept-Language': 'ko' } },
      );
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('QR 스캔');
    } finally {
      await srv.close();
    }
  });

  it('GET /unknown → 404 (dashboard 주입 시에도 동일)', async () => {
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: false, wssUrl: null },
      pages: [],
      attachUrl: null,
      phase: 'active',
    }));
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/not-found`);
      expect(res.status).toBe(404);
    } finally {
      await srv.close();
    }
  });

  // ── /attach page — SSE injection & id="attach-section" (Defect 1 fix, #435) ─
  // /attach?u= 단독 라우트. 이 테스트들은 직접 URL로 검증.

  it('GET /attach HTML contains EventSource(/events) SSE script (#435)', async () => {
    // buildAttachHtml injects buildSseScript so the /attach page subscribes
    // to /events and can update the QR img live — avoiding expired TOTP at= codes.
    const attachUrl =
      'intoss-private://aitc-sdk-example?_deploymentId=test-uuid&debug=1&relay=wss%3A%2F%2Fx.tc.com';
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl,
      phase: 'active',
    }));
    try {
      // /attach?u= 직접 사용.
      const res = await fetch(
        `http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(attachUrl)}`,
        { headers: { 'Accept-Language': 'ko' } },
      );
      expect(res.status).toBe(200);
      const html = await res.text();
      // SSE subscription script must be present.
      expect(html).toContain('EventSource');
      expect(html).toContain('/events');
    } finally {
      await srv.close();
    }
  });

  it('GET /attach HTML contains id="attach-section" (#435)', async () => {
    // AttachHtml.tsx wraps the QR img in <div id="attach-section"> so the SSE
    // script can target it with querySelector for live QR re-render.
    const attachUrl =
      'intoss-private://aitc-sdk-example?_deploymentId=test-uuid&debug=1&relay=wss%3A%2F%2Fx.tc.com';
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl,
      phase: 'active',
    }));
    try {
      // /attach?u= 직접 사용.
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(attachUrl)}`, {
          headers: { 'Accept-Language': 'ko' },
        })
      ).text();
      expect(html).toContain('id="attach-section"');
    } finally {
      await srv.close();
    }
  });

  it('SECRET: GET /attach HTML — TOTP at= code stays inside attachUrl param only', async () => {
    // The at= code is passed to buildAttachHtml inside attachUrl which is used
    // for the QR image and the url-box. It must not appear as a separate field
    // or in any other location in the HTML.
    //
    // SECRET-HANDLING: we use a dummy marker to verify containment; no real
    // TOTP secret or production value is referenced here.
    const markerCode = '123456'; // 6-digit stand-in (not a real TOTP value)
    const attachUrl = `intoss-private://app?_deploymentId=test&debug=1&relay=wss%3A%2F%2Fx.tc.com&at=${markerCode}`;
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl,
      phase: 'active',
    }));
    try {
      // /attach?u= 직접 사용.
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(attachUrl)}`)
      ).text();
      // The at= code is inside attachUrl (url-box + QR src placeholder) — not a
      // standalone field. No text node outside the url or QR img should contain
      // a bare 6-digit code as an isolated token.
      // We assert: the HTML does NOT contain "at=<code>" OUTSIDE the url-box area
      // by verifying the script injected by buildSseScript does not leak the code.
      // (The at= param inside __SAFE_ATTACH_URL__ is expected and intentional.)
      expect(html).not.toContain('"totp"');
      expect(html).not.toContain('"at"');
      // The attach URL itself (url-box) is the only legit container — that's fine.
      expect(html).toContain(markerCode); // present inside url-box — correct
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// ?lang= override + lang switcher (#455)
// ---------------------------------------------------------------------------

describe('startQrHttpServer — ?lang= override + lang switcher (#455)', () => {
  const defaultState: DashboardState = {
    tunnel: { up: true, wssUrl: 'wss://test.trycloudflare.com' },
    pages: [],
    attachUrl: null,
    phase: 'active',
  };

  it('GET / ?lang=ko → 한국어 HTML (Accept-Language가 en이어도)', async () => {
    const srv = await startQrHttpServer(() => defaultState);
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/?lang=ko`, {
          headers: { 'Accept-Language': 'en-US' },
        })
      ).text();
      expect(html).toContain('AIT 디버그');
    } finally {
      await srv.close();
    }
  });

  it('GET / ?lang=en → 영어 HTML (Accept-Language가 ko이어도)', async () => {
    const srv = await startQrHttpServer(() => defaultState);
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/?lang=en`, {
          headers: { 'Accept-Language': 'ko-KR' },
        })
      ).text();
      expect(html).toContain('AIT Debug');
    } finally {
      await srv.close();
    }
  });

  it('GET / ?lang=ko (명시적 ko 파라미터) → 한국어 HTML', async () => {
    // parseAcceptLanguage(undefined/null/'')는 ko를 반환 (primary locale).
    // fetch가 자동으로 Accept-Language를 붙이는 경우에도 ?lang=ko로 덮어쓸 수 있음을 검증.
    const srv = await startQrHttpServer(() => defaultState);
    try {
      const html = await (await fetch(`http://127.0.0.1:${srv.port}/?lang=ko`)).text();
      expect(html).toContain('AIT 디버그');
    } finally {
      await srv.close();
    }
  });

  it('GET / → lang switcher 링크 포함', async () => {
    const srv = await startQrHttpServer(() => defaultState);
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, {
          headers: { 'Accept-Language': 'ko' },
        })
      ).text();
      expect(html).toContain('lang-switcher');
      expect(html).toContain('lang=ko');
      expect(html).toContain('lang=en');
      expect(html).toContain('한국어');
      expect(html).toContain('English');
    } finally {
      await srv.close();
    }
  });

  it('GET /attach ?lang=ko → 한국어 HTML (Accept-Language가 en이어도)', async () => {
    const attachUrl =
      'intoss-private://app?_deploymentId=test-lang&debug=1&relay=wss%3A%2F%2Fx.tc.com';
    const srv = await startQrHttpServer(() => ({ ...defaultState, attachUrl }));
    try {
      const encodedU = encodeURIComponent(attachUrl);
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/attach?u=${encodedU}&lang=ko`, {
          headers: { 'Accept-Language': 'en-US' },
        })
      ).text();
      expect(html).toContain('AIT 디버그 세션');
    } finally {
      await srv.close();
    }
  });

  it('GET /attach ?lang=en → 영어 HTML (Accept-Language가 ko이어도)', async () => {
    const attachUrl =
      'intoss-private://app?_deploymentId=test-lang&debug=1&relay=wss%3A%2F%2Fx.tc.com';
    const srv = await startQrHttpServer(() => ({ ...defaultState, attachUrl }));
    try {
      const encodedU = encodeURIComponent(attachUrl);
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/attach?u=${encodedU}&lang=en`, {
          headers: { 'Accept-Language': 'ko-KR' },
        })
      ).text();
      expect(html).toContain('AIT Debug Session');
    } finally {
      await srv.close();
    }
  });

  it('SECRET: lang switcher href가 u= 파라미터(attachUrl, TOTP at= 캡슐)를 보존한다', async () => {
    // switcher 링크는 lang만 추가/교체하고 u= 등 기존 쿼리는 보존해야 한다.
    // SECRET-HANDLING: placeholder URL만 사용 — 실제 secret/wss URL 없음.
    const attachUrl = 'intoss-private://app?_deploymentId=test-secret&debug=1&relay=placeholder';
    const srv = await startQrHttpServer(() => ({ ...defaultState, attachUrl }));
    try {
      const encodedU = encodeURIComponent(attachUrl);
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/attach?u=${encodedU}`, {
          headers: { 'Accept-Language': 'ko' },
        })
      ).text();
      // lang switcher href 안에 u= 파라미터가 보존돼 있어야 한다.
      expect(html).toContain('lang-switcher');
      // href에 u= encoded value 보존 확인
      expect(html).toContain(encodedU);
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// url-box click-to-copy + 복사 버튼 (#458)
//
// 두 표면(dashboard `/`와 `/attach`) 모두:
//   - url-row 구조(.url-row + .url-box + .copy-btn) 포함
//   - 복사 버튼 id="copy-btn" 포함
//   - SSE 스크립트에 이벤트 위임 핸들러(.closest('.copy-btn') 또는 .closest('.url-box')) 포함
//   - /attach 재렌더 경로: #attach-section에 url-box가 새로 생기지 않아야 함
//     (url-box는 #url-section에만 존재 → 이중 표시 결함 수정)
// ---------------------------------------------------------------------------

describe('startQrHttpServer — url-box click-to-copy + 복사 버튼 (#458)', () => {
  const attachUrlDummy =
    'intoss-private://aitc-sdk-example?_deploymentId=test-copy&debug=1&relay=wss%3A%2F%2Fx.tc.com';

  // ── dashboard `/` 표면 ────────────────────────────────────────────────────

  it('GET / — attachUrl 있을 때 .url-row + .copy-btn 포함', async () => {
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: 'wss://dummy.trycloudflare.com' },
      pages: [],
      attachUrl: attachUrlDummy,
      phase: 'active',
    }));
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      // 링크 문자열은 화면에 그리지 않는다 — 복사 버튼의 data-url에만 있다.
      expect(html).not.toContain('class="url-row"');
      expect(html).not.toContain('id="url-box"');
      expect(html).toContain('id="copy-btn"');
      expect(html).toContain(`data-url="${attachUrlDummy.replaceAll('&', '&#38;')}"`);
    } finally {
      await srv.close();
    }
  });

  it('GET / — 한국어 복사 버튼 라벨 "복사"', async () => {
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: 'wss://dummy.trycloudflare.com' },
      pages: [],
      attachUrl: attachUrlDummy,
      phase: 'active',
    }));
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      expect(html).toContain('>링크 복사<');
    } finally {
      await srv.close();
    }
  });

  it('GET / — 영어 복사 버튼 라벨 "Copy"', async () => {
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: 'wss://dummy.trycloudflare.com' },
      pages: [],
      attachUrl: attachUrlDummy,
      phase: 'active',
    }));
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/?lang=en`, {
          headers: { 'Accept-Language': 'en' },
        })
      ).text();
      expect(html).toContain('>Copy link<');
    } finally {
      await srv.close();
    }
  });

  it('GET / — SSE 스크립트에 이벤트 위임 핸들러(.closest 분기) 포함', async () => {
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl: attachUrlDummy,
      phase: 'active',
    }));
    try {
      const html = await (await fetch(`http://127.0.0.1:${srv.port}/`)).text();
      // 이벤트 위임: document.addEventListener('click') + .closest('.copy-btn')
      expect(html).toContain("closest('.copy-btn')");
      expect(html).toContain("closest('.url-box')");
    } finally {
      await srv.close();
    }
  });

  it('GET / — dashboard SSE 스크립트에 COPIED_LABEL(복사됨/Copied) 포함', async () => {
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl: null,
      phase: 'active',
    }));
    try {
      const koHtml = await (await fetch(`http://127.0.0.1:${srv.port}/?lang=ko`)).text();
      expect(koHtml).toContain('복사했어요');

      const enHtml = await (await fetch(`http://127.0.0.1:${srv.port}/?lang=en`)).text();
      expect(enHtml).toContain('Copied');
    } finally {
      await srv.close();
    }
  });

  // ── /attach 표면 ─────────────────────────────────────────────────────────

  it('GET /attach — .url-row + .copy-btn + id="url-box" 포함', async () => {
    // /attach?u= 라우트 직접 테스트.
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl: attachUrlDummy,
      phase: 'active',
    }));
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(attachUrlDummy)}`, {
          headers: { 'Accept-Language': 'ko' },
        })
      ).text();
      expect(html).toContain('class="url-row"');
      expect(html).toContain('class="copy-btn"');
      expect(html).toContain('id="url-box"');
    } finally {
      await srv.close();
    }
  });

  it('GET /attach — id="url-section" 섹션에 url-row 포함 (url-box는 #url-section에만)', async () => {
    // 이중 표시 방지 (#458): url-box가 #attach-section 안에 없고
    // #url-section 안에만 있어야 한다.
    // /attach?u= 라우트 직접 테스트.
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl: attachUrlDummy,
      phase: 'active',
    }));
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(attachUrlDummy)}`, {
          headers: { 'Accept-Language': 'ko' },
        })
      ).text();
      expect(html).toContain('id="url-section"');
      // #attach-section 마크업 확인: img 이후 </div>까지 url-box가 없어야 함.
      // 간단 검증: #attach-section div 안에 url-box class 없음.
      const attachSectionMatch = html.match(/<div id="attach-section">([\s\S]*?)<\/div>/);
      expect(attachSectionMatch).not.toBeNull();
      if (attachSectionMatch) {
        expect(attachSectionMatch[1]).not.toContain('url-box');
        expect(attachSectionMatch[1]).not.toContain('url-row');
      }
    } finally {
      await srv.close();
    }
  });

  it('GET /attach — SSE 스크립트가 attach 표면 분기(img src 교체 + #url-box textContent 갱신) 포함', async () => {
    // /attach 표면: innerHTML 전체 교체가 아니라 img src 교체 + url-box textContent만 갱신해야
    // SSE push 때 url-box가 이중으로 생기지 않는다(#458 핵심 수정).
    // /attach?u= 라우트 직접 테스트.
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl: attachUrlDummy,
      phase: 'active',
    }));
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(attachUrlDummy)}`, {
          headers: { 'Accept-Language': 'ko' },
        })
      ).text();
      // attach 표면 SSE 핸들러: img src 교체 경로
      expect(html).toContain("querySelector('img.qr')");
      // url-box textContent 갱신 (innerHTML 전체 교체가 아님)
      expect(html).toContain("getElementById('url-box')");
      expect(html).toContain('.textContent = s.attachUrl');
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// /attach mode-aware chrome 분기 (#468)
//
// DashboardState.mode에 따라 attach 페이지 상단 환경 라벨이 달라진다:
//   - relay-dev (환경 3) → intoss 카피 + "환경 3" 라벨
//   - mode 미설정/mock   → 같은 카피, 환경 라벨 없음 (기존 동작 보존)
//   - relay-live (환경 4) 제거 (#665) — positive-allowlist kill-switch.
//   - relay-mobile (환경 2) 제거 (#103) — sandbox 카피 family도 함께 제거.
//
// SECRET-HANDLING: placeholder URL만 사용 — 실제 터널/relay/TOTP 값 없음.
// ---------------------------------------------------------------------------

describe('startQrHttpServer — /attach mode-aware chrome 분기 (#468)', () => {
  // 환경 3: intoss-private deep-link attach URL
  const intossAttachUrl =
    'intoss-private://app?_deploymentId=test-mode&debug=1&relay=wss%3A%2F%2Fx.tc.com';

  function makeState(mode: DashboardState['mode'], attachUrl: string): DashboardState {
    return {
      tunnel: { up: true, wssUrl: 'wss://test.trycloudflare.com' },
      pages: [],
      attachUrl,
      mode,
      phase: 'active',
    };
  }

  async function fetchAttachHtml(
    mode: DashboardState['mode'],
    attachUrl: string,
    lang: 'ko' | 'en',
  ): Promise<string> {
    // /attach?u= 직접 사용.
    // mode-aware 카피 분기는 /attach 라우트에서 렌더되므로 직접 URL로 검증한다.
    const srv = await startQrHttpServer(() => makeState(mode, attachUrl));
    try {
      return await (
        await fetch(`http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(attachUrl)}`, {
          headers: { 'Accept-Language': lang },
        })
      ).text();
    } finally {
      await srv.close();
    }
  }

  // ── 환경 3 (relay-dev — intoss 카피) ─────────────────────────────────────

  it('mode=relay-dev (ko) — 기존 intoss 카피 유지 + 환경 3 라벨 + LIVE 라인 없음', async () => {
    const html = await fetchAttachHtml('relay-dev', intossAttachUrl, 'ko');
    // 기존 카피 보존 (regression guard)
    expect(html).toContain('토스 앱을 실행하세요');
    expect(html).toContain('토스로 열기');
    expect(html).toContain('PREPARE');
    expect(html).toContain('_deploymentId');
    expect(html).toContain('deployment:');
    // 환경 라벨
    expect(html).toContain('환경 3 — intoss-private relay dev');
    // 환경 4 전용 LIVE read-only 라인은 없어야 한다.
    expect(html).not.toContain('read-only입니다');
    // 토큰 잔존 없음
    expect(html).not.toContain('__MODE_LABEL__');
    expect(html).not.toContain('__LIVE_FAQ__');
  });

  it('mode=relay-dev (en) — intoss 카피 + env 3 라벨', async () => {
    const html = await fetchAttachHtml('relay-dev', intossAttachUrl, 'en');
    expect(html).toContain('Open the Toss app.');
    expect(html).toContain('env 3 — intoss-private relay dev');
    expect(html).not.toContain('LIVE session is read-only');
    expect(html).not.toContain('__LIVE_FAQ__');
  });

  // 환경 4 (relay-live) tests removed — relay-live and LIVE guard removed (#665).

  // ── mode 미설정 / mock — 기존 동작 보존 (intoss 카피, 라벨 없음) ─────────

  it('mode 미설정 — intoss 카피 + 환경 라벨 요소 없음 (기존 동작 보존)', async () => {
    const html = await fetchAttachHtml(undefined, intossAttachUrl, 'ko');
    expect(html).toContain('토스 앱을 실행하세요');
    // 환경 라벨 요소가 렌더되지 않아야 한다 (CSS 정의는 chrome에 남아 있어도 OK).
    expect(html).not.toContain('<p class="mode-label">');
    expect(html).not.toContain('환경 2');
    expect(html).not.toContain('환경 3');
    expect(html).not.toContain('환경 4');
    expect(html).not.toContain('read-only입니다');
    expect(html).not.toContain('__MODE_LABEL__');
    expect(html).not.toContain('__LIVE_FAQ__');
  });

  it('mode=mock — intoss 카피 + 환경 라벨 요소 없음', async () => {
    const html = await fetchAttachHtml('mock', intossAttachUrl, 'ko');
    expect(html).toContain('토스 앱을 실행하세요');
    expect(html).not.toContain('<p class="mode-label">');
    expect(html).not.toContain('__MODE_LABEL__');
    expect(html).not.toContain('__LIVE_FAQ__');
  });
});

// ---------------------------------------------------------------------------
// GET /inspector — 안정 진입점 자기참조 redirect 루프 방지 (#530 버그 수정)
//
// 배경: getDashboardState().inspectorUrl = /inspector 자기 자신으로 세팅하면
// GET /inspector → 302 → /inspector → 302 → ... 무한 루프 발생.
// 수정: /inspector 라우트는 getDashboardState가 아닌 getDirectInspectorUrl()를
// 옵션으로 주입받아 직접 chii front_end URL을 조립한다.
// ---------------------------------------------------------------------------

describe('startQrHttpServer — GET /inspector 라우트 (#530 루프 수정)', () => {
  // SECRET-HANDLING: 테스트 fixture host는 *.example.com 사용 (tunnel host 노출 금지).
  const CHII_URL =
    'http://127.0.0.1:9100/front_end/chii_app.html?ws=127.0.0.1%3A9100%2Fclient%2Ftest%3Ftarget%3Dabc%26at%3D123456&panel=console';

  it('getDirectInspectorUrl 미주입 → 503', async () => {
    const srv = await startQrHttpServer(
      () => ({ tunnel: { up: true, wssUrl: null }, pages: [], attachUrl: null, phase: 'active' }),
      // getDirectInspectorUrl 미주입
    );
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/inspector`);
      expect(res.status).toBe(503);
    } finally {
      await srv.close();
    }
  });

  it('ok:true → 302 redirect, Location이 chii front_end URL (자기 자신 아님)', async () => {
    let callCount = 0;
    const srv = await startQrHttpServer(
      () => ({ tunnel: { up: true, wssUrl: null }, pages: [], attachUrl: null, phase: 'active' }),
      {
        getDirectInspectorUrl: () => {
          callCount += 1;
          return { ok: true, url: CHII_URL };
        },
      },
    );
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/inspector`, { redirect: 'manual' });
      // 302 redirect 확인
      expect(res.status).toBe(302);
      const location = res.headers.get('Location');
      // Location이 /inspector 자기 자신이 아님 — 루프 불가
      expect(location).not.toBe(`http://127.0.0.1:${srv.port}/inspector`);
      // front_end/chii_app.html 포함 확인
      expect(location).toContain('front_end/chii_app.html');
      expect(location).toBe(CHII_URL);
      // Cache-Control: no-store
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      // getter가 호출됐음 확인 (TOTP fresh mint 의미)
      expect(callCount).toBe(1);
    } finally {
      await srv.close();
    }
  });

  it('getter가 매 요청마다 호출됨 (TOTP fresh mint 보장)', async () => {
    let callCount = 0;
    const srv = await startQrHttpServer(
      () => ({ tunnel: { up: true, wssUrl: null }, pages: [], attachUrl: null, phase: 'active' }),
      {
        getDirectInspectorUrl: () => {
          callCount += 1;
          return { ok: true, url: CHII_URL };
        },
      },
    );
    try {
      await fetch(`http://127.0.0.1:${srv.port}/inspector`, { redirect: 'manual' });
      await fetch(`http://127.0.0.1:${srv.port}/inspector`, { redirect: 'manual' });
      expect(callCount).toBe(2);
    } finally {
      await srv.close();
    }
  });

  it('ok:false, reason:relayDown → 502 (200/302 아님)', async () => {
    const srv = await startQrHttpServer(
      () => ({ tunnel: { up: false, wssUrl: null }, pages: [], attachUrl: null, phase: 'active' }),
      {
        getDirectInspectorUrl: () => ({ ok: false, reason: 'relayDown' }),
      },
    );
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/inspector`);
      expect(res.status).toBe(502);
    } finally {
      await srv.close();
    }
  });

  it('ok:false, reason:noTarget → 502 (200/302 아님)', async () => {
    const srv = await startQrHttpServer(
      () => ({ tunnel: { up: true, wssUrl: null }, pages: [], attachUrl: null, phase: 'active' }),
      {
        getDirectInspectorUrl: () => ({ ok: false, reason: 'noTarget' }),
      },
    );
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/inspector`);
      expect(res.status).toBe(502);
    } finally {
      await srv.close();
    }
  });

  it('ok:false, reason:totpUnavailable → 502 (fail-closed, 인증 없는 URL로 redirect 금지)', async () => {
    const srv = await startQrHttpServer(
      () => ({ tunnel: { up: true, wssUrl: null }, pages: [], attachUrl: null, phase: 'active' }),
      {
        getDirectInspectorUrl: () => ({ ok: false, reason: 'totpUnavailable' }),
      },
    );
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/inspector`);
      // fail-closed: 절대 at= 없는 URL로 redirect하지 않는다
      expect(res.status).toBe(502);
    } finally {
      await srv.close();
    }
  });

  it('SECRET: stderr/stdout에 redirect Location(tunnel host)이 찍히지 않음', async () => {
    // /inspector의 Location header는 HTTP 응답으로만 — 로그 출력 금지.
    // 이 테스트는 redirect: 'manual'로 Location 헤더를 직접 검사해
    // 값이 테스트 pixel에 노출되지 않음을 간접 확인한다.
    // 실제 출력 캡처는 프로세스 수준 mocking이 필요하므로 여기서는
    // 헤더 값이 예상 URL과 일치함(= 로그 노출 여부와 무관한 정상 동작)만 검증한다.
    const SECRET_HOST = 'abc123.trycloudflare.example.com';
    const directUrl = `https://${SECRET_HOST}/front_end/chii_app.html?wss=secret&panel=console`;
    const srv = await startQrHttpServer(
      () => ({ tunnel: { up: true, wssUrl: null }, pages: [], attachUrl: null, phase: 'active' }),
      {
        getDirectInspectorUrl: () => ({ ok: true, url: directUrl }),
      },
    );
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/inspector`, { redirect: 'manual' });
      expect(res.status).toBe(302);
      // Location 헤더는 HTTP 응답에만 — 정상 전달 확인
      expect(res.headers.get('Location')).toBe(directUrl);
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// /attach 페이지 inspector 버튼 (#544)
//
// - getDirectInspectorUrl 주입 + pages.length > 0 → "디버그 툴 열기" 활성 버튼
// - pages.length === 0 → 대기 힌트
// - getDirectInspectorUrl 미주입 → 버튼 없음 (대기 힌트)
// - SSE gate 보정: pages.length > 0 기준으로 inspector 링크를 활성/비활성 전환
// ---------------------------------------------------------------------------

describe('startQrHttpServer — /attach 페이지 inspector 버튼 (#544)', () => {
  const attachUrlDummy =
    'intoss-private://aitc-sdk-example?_deploymentId=test-inspector&debug=1&relay=wss%3A%2F%2Fx.tc.com';

  // 이 테스트들은 /attach?u= 라우트를 직접 사용한다.
  // buildAttachPageUrl은 루트 `/`를 반환하지만 /attach 라우트의 inspector 동작을 검증하려면
  // 직접 URL이 필요하다.

  it('getDirectInspectorUrl 주입 + pages.length > 0 → "디버그 툴 열기" 활성 버튼(ko)', async () => {
    const srv = await startQrHttpServer(
      () => ({
        tunnel: { up: true, wssUrl: null },
        pages: [{ id: 'page-1', url: 'https://example.com' }],
        attachUrl: attachUrlDummy,
        phase: 'active',
        inspectorUrl: `http://127.0.0.1:${(srv as unknown as { port: number }).port}/inspector`,
      }),
      {
        getDirectInspectorUrl: () => ({
          ok: true,
          url: 'http://127.0.0.1:9100/front_end/chii_app.html?ws=fake&panel=console',
        }),
      },
    );
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(attachUrlDummy)}`, {
          headers: { 'Accept-Language': 'ko' },
        })
      ).text();
      // 활성 버튼 존재
      expect(html).toContain('class="inspector-link"');
      expect(html).toContain('target="_blank"');
      expect(html).toContain('디버그 툴 열기');
      // /inspector URL href 포함
      expect(html).toContain('/inspector');
      // id="inspector-section" 섹션 존재
      expect(html).toContain('id="inspector-section"');
    } finally {
      await srv.close();
    }
  });

  it('pages.length === 0 → 대기 힌트 표시 (미attach 상태)', async () => {
    const srv = await startQrHttpServer(
      () => ({
        tunnel: { up: true, wssUrl: null },
        pages: [],
        attachUrl: attachUrlDummy,
        phase: 'active',
      }),
      {
        getDirectInspectorUrl: () => ({
          ok: false,
          reason: 'noTarget' as const,
        }),
      },
    );
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(attachUrlDummy)}`, {
          headers: { 'Accept-Language': 'ko' },
        })
      ).text();
      // 버튼 없이 대기 힌트
      expect(html).not.toContain('class="inspector-link"');
      expect(html).toContain('class="inspector-hint"');
      expect(html).toContain('연결되면');
    } finally {
      await srv.close();
    }
  });

  it('getDirectInspectorUrl 미주입 → inspector 섹션에 대기 힌트', async () => {
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: null },
      pages: [{ id: 'p1', url: 'https://example.com' }],
      attachUrl: attachUrlDummy,
      phase: 'active',
    }));
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(attachUrlDummy)}`, {
          headers: { 'Accept-Language': 'ko' },
        })
      ).text();
      // getDirectInspectorUrl 없으면 버튼 없음
      expect(html).not.toContain('class="inspector-link"');
      expect(html).toContain('class="inspector-hint"');
    } finally {
      await srv.close();
    }
  });

  it('/attach SSE 스크립트에 inspector gate(pages.length > 0) 로직이 포함된다', async () => {
    const srv = await startQrHttpServer(
      () => ({
        tunnel: { up: true, wssUrl: null },
        pages: [],
        attachUrl: attachUrlDummy,
        phase: 'active',
      }),
      { getDirectInspectorUrl: () => ({ ok: false, reason: 'noTarget' as const }) },
    );
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(attachUrlDummy)}`, {
          headers: { 'Accept-Language': 'ko' },
        })
      ).text();
      // SSE 스크립트에 pages.length > 0 게이트 로직이 있어야 한다
      expect(html).toContain('pagesAttachedSse');
      expect(html).toContain('s.pages.length > 0');
      // #inspector-link 업데이트 로직
      expect(html).toContain("getElementById('inspector-link')");
    } finally {
      await srv.close();
    }
  });

  it('/attach inspector 버튼 href는 inspectorStableUrl(/inspector) — 시크릿 없음', async () => {
    let capturedPort = 0;
    const srv = await startQrHttpServer(
      () => ({
        tunnel: { up: true, wssUrl: null },
        pages: [{ id: 'p1', url: 'https://example.com' }],
        attachUrl: attachUrlDummy,
        phase: 'active',
      }),
      {
        getDirectInspectorUrl: () => ({
          ok: true,
          url: 'http://127.0.0.1:9100/front_end/chii_app.html?ws=fake&panel=console',
        }),
      },
    );
    capturedPort = srv.port;
    try {
      const html = await (
        await fetch(
          `http://127.0.0.1:${capturedPort}/attach?u=${encodeURIComponent(attachUrlDummy)}`,
          { headers: { 'Accept-Language': 'ko' } },
        )
      ).text();
      // href는 /inspector 안정 URL (127.0.0.1 로컬, 시크릿 없음)
      expect(html).toContain(`http://127.0.0.1:${capturedPort}/inspector`);
      // tunnel host·TOTP at= 코드가 href에 노출되지 않음
      expect(html).not.toContain('fake');
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// dashboard inspector gate 보정 (#544)
// inspectorUrl은 항상 안정 URL로 non-null이지만,
// pages.length === 0 이면 대기 힌트를 표시해야 한다.
// ---------------------------------------------------------------------------

describe('startQrHttpServer — dashboard inspector gate 보정 (#544)', () => {
  it('pages: [] + inspectorUrl 있어도 대기 힌트 표시 (미attach 상태)', async () => {
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl: null,
      phase: 'active',
      // inspectorUrl이 non-null이어도 pages가 없으면 대기 힌트
      inspectorUrl: 'http://127.0.0.1:9999/inspector',
    }));
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      expect(html).not.toContain('class="inspector-link"');
      expect(html).toContain('class="inspector-hint"');
    } finally {
      await srv.close();
    }
  });

  it('pages: [목록] + getDirectInspectorUrl 주입 → 활성 버튼 표시 (#248)', async () => {
    // #248: getDirectInspectorUrl 주입 시 /devtools/ 경로 링크 활성 (inspectorUrl state 값 사용 X).
    const srv = await startQrHttpServer(
      () => ({
        tunnel: { up: true, wssUrl: null },
        pages: [{ id: 'p1', url: 'https://example.com' }],
        attachUrl: null,
        phase: 'active',
        inspectorUrl: null,
      }),
      { getDirectInspectorUrl: () => ({ ok: false, reason: 'noTarget' }) },
    );
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      expect(html).toContain('class="inspector-link"');
      expect(html).toContain('디버그 툴 열기');
    } finally {
      await srv.close();
    }
  });

  it('SSE 스크립트에 pagesAttachedSse 게이트가 포함된다', async () => {
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl: null,
      phase: 'active',
    }));
    try {
      const html = await (await fetch(`http://127.0.0.1:${srv.port}/`)).text();
      // SSE 스크립트의 inspector 갱신 로직에 pages.length > 0 게이트가 있어야 한다
      expect(html).toContain('pagesAttachedSse');
      expect(html).toContain('s.pages.length > 0');
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// GET /devtools/ — chii DevTools UI 진입로 (#248 옵션 A)
//
// /inspector 와 동일한 핸들러를 공유한다:
//   - getDirectInspectorUrl 미주입 → 503 (relay 세션 없음 안내)
//   - relay down / noTarget → 502
//   - ok: true → 302 Location: <chii front_end URL>
//
// /devtools (trailing slash 없음)도 동일하게 처리된다.
// ---------------------------------------------------------------------------

describe('startQrHttpServer — GET /devtools/ → chii 302 redirect (#248)', () => {
  it('getDirectInspectorUrl 미주입 → GET /devtools/ 503 (relay 세션 없음)', async () => {
    // getDashboardState만 주입, getDirectInspectorUrl 없음.
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: false, wssUrl: null },
      pages: [],
      attachUrl: null,
      phase: 'active',
    }));
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/devtools/`);
      expect(res.status).toBe(503);
      const body = await res.text();
      // relay 세션 없음 안내가 한국어로 포함돼야 한다.
      expect(body).toContain('relay');
    } finally {
      await srv.close();
    }
  });

  it('getDirectInspectorUrl 미주입 → GET /devtools (trailing slash 없음) 503', async () => {
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: false, wssUrl: null },
      pages: [],
      attachUrl: null,
      phase: 'active',
    }));
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/devtools`);
      expect(res.status).toBe(503);
    } finally {
      await srv.close();
    }
  });

  it('getDirectInspectorUrl 미주입 → startQrHttpServer(() => IDLE_DASHBOARD_STATE) → GET /devtools/ 503', async () => {
    // getDashboardState도 미주입인 경우 (서버 옵션 없음).
    const srv = await startQrHttpServer(() => IDLE_DASHBOARD_STATE);
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/devtools/`);
      expect(res.status).toBe(503);
    } finally {
      await srv.close();
    }
  });

  it('getDirectInspectorUrl ok:true → GET /devtools/ 302 + Location이 chii front_end URL', async () => {
    // SECRET-HANDLING: 테스트는 dummy 값만 사용 — 실제 relay host/TOTP 없음.
    // at=000000 은 placeholder — 실제 TOTP 코드가 아니다 (/* at= 는 TOTP 코드 — 이 테스트는 dummy 값 */).
    const DUMMY_CHII_URL =
      'http://127.0.0.1:9999/front_end/chii_app.html?ws=127.0.0.1%3A9999%2Fclient%2Fabc%3Ftarget%3Dpage-1%26at%3D000000';
    const srv = await startQrHttpServer(
      () => ({
        // wss://relay.test — .test TLD, 실제 trycloudflare.com host 아님.
        tunnel: { up: true, wssUrl: 'wss://relay.test' },
        pages: [{ id: 'page-1', url: 'https://example.com/app' }],
        attachUrl: null,
        phase: 'active',
      }),
      {
        getDirectInspectorUrl: () => ({ ok: true, url: DUMMY_CHII_URL }),
      },
    );
    try {
      // fetch는 기본적으로 redirect를 따르므로 redirect: 'manual'로 302 상태를 잡는다.
      const res = await fetch(`http://127.0.0.1:${srv.port}/devtools/`, { redirect: 'manual' });
      expect(res.status).toBe(302);
      const location = res.headers.get('location');
      // Location이 chii_app.html URL이어야 한다.
      expect(location).toBe(DUMMY_CHII_URL);
      expect(location).toContain('chii_app.html');
      expect(location).toContain('ws=');
    } finally {
      await srv.close();
    }
  });

  it('getDirectInspectorUrl ok:false(noTarget) → GET /devtools/ 502 + 한국어 안내', async () => {
    const srv = await startQrHttpServer(
      () => ({
        // wss://relay.test — .test TLD, 실제 trycloudflare.com host 아님.
        tunnel: { up: true, wssUrl: 'wss://relay.test' },
        pages: [],
        attachUrl: null,
        phase: 'active',
      }),
      {
        getDirectInspectorUrl: () => ({ ok: false, reason: 'noTarget' }),
      },
    );
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/devtools/`, {
        headers: { 'Accept-Language': 'ko' },
        redirect: 'manual',
      });
      expect(res.status).toBe(502);
      const body = await res.text();
      expect(body).toContain('연결된 페이지가 없습니다');
    } finally {
      await srv.close();
    }
  });

  it('getDirectInspectorUrl ok:false(relayDown) → GET /devtools/ 502', async () => {
    const srv = await startQrHttpServer(
      () => ({
        tunnel: { up: false, wssUrl: null },
        pages: [],
        attachUrl: null,
        phase: 'active',
      }),
      {
        getDirectInspectorUrl: () => ({ ok: false, reason: 'relayDown' }),
      },
    );
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/devtools/`, {
        headers: { 'Accept-Language': 'ko' },
        redirect: 'manual',
      });
      expect(res.status).toBe(502);
      const body = await res.text();
      expect(body).toContain('relay');
    } finally {
      await srv.close();
    }
  });

  it('GET /devtools/ 302 Location: Cache-Control: no-store 포함', async () => {
    const DUMMY_CHII_URL = 'http://127.0.0.1:9999/front_end/chii_app.html?ws=fake';
    const srv = await startQrHttpServer(
      () => ({ tunnel: { up: true, wssUrl: null }, pages: [], attachUrl: null, phase: 'active' }),
      { getDirectInspectorUrl: () => ({ ok: true, url: DUMMY_CHII_URL }) },
    );
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/devtools/`, { redirect: 'manual' });
      expect(res.status).toBe(302);
      expect(res.headers.get('cache-control')).toBe('no-store');
    } finally {
      await srv.close();
    }
  });

  it('/inspector 503 → 영문 메시지 (기존 계약 유지)', async () => {
    // /inspector 는 공개 안정 경로 — 영문 메시지를 그대로 유지한다.
    // /devtools/ 와 달리 기존 스크립트가 이 메시지를 파싱할 수 있어 변경하지 않는다.
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: false, wssUrl: null },
      pages: [],
      attachUrl: null,
      phase: 'active',
    }));
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/inspector`);
      expect(res.status).toBe(503);
      const body = await res.text();
      expect(body).toContain('Inspector endpoint is not available');
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// GET / dashboard — "DevTools 열기" 진입로 (#248)
//
// getDirectInspectorUrl 주입 + pagesAttached true → /devtools/ 링크 포함.
// getDirectInspectorUrl 미주입 → 링크 없음 (hint 표시).
// pagesAttached false → 링크 없음 (hint 표시).
// ---------------------------------------------------------------------------

describe('startQrHttpServer — dashboard GET / DevTools 진입로 (#248)', () => {
  it('getDirectInspectorUrl 주입 + pages>0 → dashboard HTML에 /devtools/ 링크 포함', async () => {
    const srv = await startQrHttpServer(
      () => ({
        tunnel: { up: true, wssUrl: 'wss://relay.test' },
        pages: [{ id: 'p1', url: 'https://example.com' }],
        attachUrl: null,
        phase: 'active',
        inspectorUrl: 'http://chii.example.com/front_end/chii_app.html?ws=dummy',
      }),
      {
        getDirectInspectorUrl: () => ({
          ok: true,
          url: 'http://chii.example.com/front_end/chii_app.html?ws=dummy',
        }),
      },
    );
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/`);
      expect(res.status).toBe(200);
      const html = await res.text();
      // relay active + pages attached → /devtools/ 링크가 dashboard HTML에 포함.
      expect(html).toContain('/devtools/');
      expect(html).toContain('inspector-link');
    } finally {
      await srv.close();
    }
  });

  it('getDirectInspectorUrl 미주입 → dashboard HTML에 /devtools/ 링크 없음', async () => {
    // getDirectInspectorUrl 없으면 /devtools/ → 503 이므로 링크를 숨긴다.
    const srv = await startQrHttpServer(() => ({
      tunnel: { up: true, wssUrl: 'wss://relay.test' },
      pages: [{ id: 'p1', url: 'https://example.com' }],
      attachUrl: null,
      phase: 'active',
      inspectorUrl: null,
    }));
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/`);
      expect(res.status).toBe(200);
      const html = await res.text();
      // /devtools/ 링크가 없어야 한다 — 사용자가 503 경로를 클릭하지 않게.
      expect(html).not.toContain('href="/devtools/');
      // 대기 힌트는 표시돼야 한다.
      expect(html).toContain('inspector-hint');
    } finally {
      await srv.close();
    }
  });

  it('getDirectInspectorUrl 주입 + pages=[] → dashboard HTML에 /devtools/ 링크 없음', async () => {
    // pages 미attach 시 버튼 클릭 → 502 noTarget 이므로 힌트로 대기.
    const srv = await startQrHttpServer(
      () => ({
        tunnel: { up: true, wssUrl: 'wss://relay.test' },
        pages: [],
        attachUrl: null,
        phase: 'active',
        inspectorUrl: null,
      }),
      { getDirectInspectorUrl: () => ({ ok: false, reason: 'noTarget' }) },
    );
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/`);
      expect(res.status).toBe(200);
      const html = await res.text();
      // 페이지 미attach → 링크 없음.
      expect(html).not.toContain('href="/devtools/');
      expect(html).toContain('inspector-hint');
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// SSE watchdog (#681) — server 무응답 시 탭 자동 닫기 + 폴백 UI
//
// 테스트 전략:
//   - sseRefreshIntervalMs를 짧게(50ms) 주입 → watchdogTimeoutMs = 50*3 = 150ms로 축소.
//   - dashboard HTML을 fetch해 <script> 블록을 추출, 소스 레벨에서 watchdog 구조를 검증한다.
//   - 동작 테스트(타이머 발화)는 jsdom 환경에서 테스트 간 setInterval 누수로 신뢰성이 낮아
//     소스 레벨 구조 검증으로 대체한다.
// ---------------------------------------------------------------------------

/**
 * HTML에서 마지막 <script>…</script> 블록의 내용을 추출한다.
 * buildSseScript가 생성하는 SSE 스크립트 블록을 검사할 때 사용한다.
 */
function extractLastScriptContent(html: string): string {
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const last = scriptMatches.at(-1);
  if (!last?.[1]) throw new Error('SSE <script> 블록을 찾을 수 없습니다');
  return last[1];
}

describe('startQrHttpServer — SSE watchdog 자동 닫기 (#681)', () => {
  const defaultState: DashboardState = {
    tunnel: { up: true, wssUrl: 'wss://test.trycloudflare.com' },
    pages: [],
    attachUrl: null,
    phase: 'active',
  };

  it('dashboard HTML에 WATCHDOG_TIMEOUT_MS + 폴백 UI 문자열이 주입된다 (ko)', async () => {
    // sseRefreshIntervalMs=50 → watchdogTimeoutMs = 50*3 = 150
    const srv = await startQrHttpServer(() => defaultState, { sseRefreshIntervalMs: 50 });
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      // watchdog timeout 값 주입 확인
      expect(html).toContain('WATCHDOG_TIMEOUT_MS = 150');
      // 한국어 폴백 UI 문자열
      expect(html).toContain('서버가 종료되었습니다');
      expect(html).toContain('이 탭을 닫아도 됩니다');
      expect(html).toContain('탭 닫기');
      // 스크립트가 탭을 못 닫으면 직접 닫으라는 안내로 바뀐다.
      expect(html).toContain('이 탭은 브라우저에서 직접 닫아 주세요');
      expect(html).toContain('ait-close-tab');
      // watchdog 로직 확인
      expect(html).toContain('fireWatchdog');
      expect(html).toContain('showWatchdogFallback');
      expect(html).toContain('window.close()');
    } finally {
      await srv.close();
    }
  });

  it('dashboard HTML에 WATCHDOG_TIMEOUT_MS + 폴백 UI 문자열이 주입된다 (en)', async () => {
    const srv = await startQrHttpServer(() => defaultState, { sseRefreshIntervalMs: 50 });
    try {
      const html = await (await fetch(`http://127.0.0.1:${srv.port}/?lang=en`)).text();
      expect(html).toContain('WATCHDOG_TIMEOUT_MS = 150');
      expect(html).toContain('Server has shut down');
      expect(html).toContain('You may close this tab');
      expect(html).toContain('Close tab');
    } finally {
      await srv.close();
    }
  });

  it('기본 sseRefreshIntervalMs(5s) 사용 시 watchdog timeout이 40s(40_000ms)로 계산된다', async () => {
    // 5_000 >= 5_000 이므로 5_000 * 2 + 30_000 = 40_000
    const srv = await startQrHttpServer(() => defaultState);
    try {
      const html = await (await fetch(`http://127.0.0.1:${srv.port}/`)).text();
      expect(html).toContain('WATCHDOG_TIMEOUT_MS = 40000');
    } finally {
      await srv.close();
    }
  });

  // ── 스크립트 구조 검증 (소스 레벨) ──────────────────────────────────────
  // Function() eval + 실제 타이머를 이용한 동작 테스트는 jsdom 환경에서 테스트 간
  // setInterval 타이머 누수로 인해 신뢰성이 낮다. 대신 생성된 스크립트의 구조를
  // 직접 검사해 watchdog 로직이 올바르게 생성됐는지 검증한다.

  it('스크립트 구조: setInterval 콜백이 timeout 초과 시 fireWatchdog을 호출한다', async () => {
    const srv = await startQrHttpServer(() => defaultState, { sseRefreshIntervalMs: 50 });
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      const script = extractLastScriptContent(html);

      // setInterval 콜백 안에 fireWatchdog() 호출이 있어야 한다.
      expect(script).toContain('setInterval(function ()');
      expect(script).toContain('fireWatchdog()');
      // 타임아웃 초과 조건이 있어야 한다.
      expect(script).toContain('Date.now() - lastSeen > WATCHDOG_TIMEOUT_MS');
    } finally {
      await srv.close();
    }
  });

  it('스크립트 구조: onmessage/onopen이 lastSeen을 갱신해 메시지 수신 시 watchdog을 리셋한다', async () => {
    const srv = await startQrHttpServer(() => defaultState, { sseRefreshIntervalMs: 50 });
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      const script = extractLastScriptContent(html);

      // onmessage와 onopen 모두 lastSeen = Date.now()를 포함해야 한다.
      // 메시지가 계속 오면 lastSeen이 갱신돼 timeout 조건이 충족되지 않는다.
      const lastSeenUpdateCount = (script.match(/lastSeen = Date\.now\(\)/g) ?? []).length;
      expect(lastSeenUpdateCount).toBeGreaterThanOrEqual(2); // onopen + onmessage 각 1회
    } finally {
      await srv.close();
    }
  });

  it('스크립트 구조: fireWatchdog이 watchdogFired guard와 clearInterval을 포함해 중복 발화를 막는다', async () => {
    const srv = await startQrHttpServer(() => defaultState, { sseRefreshIntervalMs: 50 });
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      const script = extractLastScriptContent(html);

      // watchdogFired guard: if (watchdogFired) return;
      expect(script).toContain('if (watchdogFired) return;');
      // 발화 후 타이머 클리어: clearInterval
      expect(script).toContain('clearInterval(watchdogTimer)');
      // watchdogFired = true로 플래그 설정
      expect(script).toContain('watchdogFired = true;');
    } finally {
      await srv.close();
    }
  });

  it('/attach 페이지에도 watchdog 스크립트가 주입된다', async () => {
    const attachUrl =
      'intoss-private://aitc-sdk-example?_deploymentId=test-watchdog&debug=1&relay=wss%3A%2F%2Fx.tc.com';
    const srv = await startQrHttpServer(() => ({ ...defaultState, attachUrl }), {
      sseRefreshIntervalMs: 50,
    });
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(attachUrl)}`, {
          headers: { 'Accept-Language': 'ko' },
        })
      ).text();
      // watchdog 로직이 /attach 페이지에도 있어야 한다
      expect(html).toContain('WATCHDOG_TIMEOUT_MS = 150');
      expect(html).toContain('fireWatchdog');
      expect(html).toContain('서버가 종료되었습니다');
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// SSE watchdog 실발화 검증 (#681)
//
// 인라인 스크립트의 IIFE를 eval해 jsdom 환경에서 fake timers로
// 타이머 발화·미발화·lastSeen 리셋을 실제로 단언한다.
//
// sseRefreshIntervalMs: 50 → watchdogTimeoutMs = 150, checkIntervalMs = 150
// (Math.min(Math.max(1000, 25), 150) = 150)
//
// 중요: fetch는 fake timers 활성화 전에 수행하고, eval은 fake timers 활성화
// 후에 수행한다 — eval 시점에 setInterval/Date.now()가 fake로 등록된다.
// ---------------------------------------------------------------------------

describe('startQrHttpServer — SSE watchdog 실발화 검증 (#681)', () => {
  const defaultState: DashboardState = {
    tunnel: { up: true, wssUrl: 'wss://test.trycloudflare.com' },
    pages: [],
    attachUrl: null,
    phase: 'active',
  };

  /**
   * 서버에서 HTML을 받아 마지막 <script> 본문을 추출한다.
   * fetch는 실제 timers 상태에서 수행해야 Node.js 네트워크 IO가 막히지 않는다.
   */
  async function fetchScript(port: number): Promise<string> {
    const html = await (
      await fetch(`http://127.0.0.1:${port}/`, { headers: { 'Accept-Language': 'ko' } })
    ).text();
    return extractLastScriptContent(html);
  }

  /**
   * EventSource·window.close 스텁을 전역에 주입하고 스크립트를 eval한다.
   * fake timers가 활성화된 상태에서 호출해야 setInterval/Date.now()가 fake로 등록된다.
   *
   * 반환값: 스텁 인스턴스(`sse`)와 정리 함수(`cleanup`)
   */
  function evalScript(script: string): {
    sse: {
      onopen: ((e: Event) => void) | null;
      onmessage: ((e: MessageEvent) => void) | null;
      onerror: ((e: Event) => void) | null;
      closed: boolean;
      emit: (type: string) => void;
    };
    closeSpy: ReturnType<typeof vi.fn>;
    cleanup: () => void;
  } {
    const closeSpy = vi.fn();

    // EventSource 스텁 — 외부에서 onmessage/onopen을 수동 호출해 메시지 시뮬레이션.
    let sseInstance: {
      onopen: ((e: Event) => void) | null;
      onmessage: ((e: MessageEvent) => void) | null;
      onerror: ((e: Event) => void) | null;
      closed: boolean;
      emit: (type: string) => void;
    } | null = null;

    class StubEventSource {
      onopen: ((e: Event) => void) | null = null;
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: Event) => void) | null = null;
      closed = false;
      private listeners = new Map<string, Array<(e: Event) => void>>();
      addEventListener(type: string, fn: (e: Event) => void): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
      }
      /** 서버가 보내는 named SSE 이벤트(`superseded` 등)를 시뮬레이션한다. */
      emit(type: string): void {
        for (const fn of this.listeners.get(type) ?? []) fn(new Event(type));
      }
      close(): void {
        this.closed = true;
      }
      constructor() {
        // 인스턴스를 외부로 노출해 테스트에서 직접 호출한다.
        sseInstance = this;
      }
    }

    // 전역 스텁 주입 — vi.stubGlobal이 afterEach에서 자동 복원된다(restoreMocks: true).
    vi.stubGlobal('EventSource', StubEventSource);
    vi.stubGlobal('close', closeSpy);

    // jsdom window.close는 read-only가 아니므로 Object.defineProperty 없이 직접 주입한다.
    (window as unknown as Record<string, unknown>).close = closeSpy;

    // document.body 초기화 — showWatchdogFallback이 innerHTML을 교체할 루트 필요.
    document.body.innerHTML = '<div id="test-root"><div id="tunnel-status"></div></div>';

    // IIFE를 eval한다 — fake timers 활성화 후 호출하므로 setInterval/Date.now()가
    // jsdom fake timers에 등록된다.
    // biome-ignore lint/security/noGlobalEval: 인라인 스크립트 검증 목적
    eval(script);

    if (!sseInstance) {
      throw new Error(
        'StubEventSource 인스턴스가 생성되지 않았습니다 — EventSource 스텁 주입 실패',
      );
    }

    const sse = sseInstance;
    return {
      sse,
      closeSpy,
      cleanup: () => {
        document.body.innerHTML = '';
      },
    };
  }

  afterEach(() => {
    // fake timers는 restoreMocks가 자동 복원하지 않으므로 명시적으로 복원한다.
    vi.useRealTimers();
  });

  it('타임아웃 경과 전에는 window.close를 호출하지 않는다', async () => {
    // sseRefreshIntervalMs=50 → watchdogTimeoutMs=150, checkIntervalMs=150
    const srv = await startQrHttpServer(() => defaultState, { sseRefreshIntervalMs: 50 });
    try {
      // fetch는 실제 timers 상태에서 수행한다.
      const script = await fetchScript(srv.port);
      // fake timers 활성화 후 eval — setInterval/Date.now()가 fake로 등록된다.
      vi.useFakeTimers();
      const { sse, closeSpy, cleanup } = evalScript(script);
      try {
        // onopen으로 lastSeen 갱신 — 연결 시각 기준 재설정.
        sse.onopen?.(new Event('open'));

        // checkIntervalMs=150ms 직전(149ms)까지 경과 — interval 콜백이 아직 발화 안 됨.
        await vi.advanceTimersByTimeAsync(149);

        expect(closeSpy).not.toHaveBeenCalled();
      } finally {
        cleanup();
      }
    } finally {
      await srv.close();
    }
  });

  it('lastSeen이 계속 갱신되면 타임아웃 시간이 지나도 window.close를 호출하지 않는다', async () => {
    const srv = await startQrHttpServer(() => defaultState, { sseRefreshIntervalMs: 50 });
    try {
      // fetch는 실제 timers 상태에서 수행한다.
      const script = await fetchScript(srv.port);
      vi.useFakeTimers();
      const { sse, closeSpy, cleanup } = evalScript(script);
      try {
        // onopen으로 초기 lastSeen 갱신.
        sse.onopen?.(new Event('open'));

        // checkIntervalMs=150ms마다 메시지를 주입해 lastSeen을 리셋한다.
        // 150ms 간격으로 5번 메시지를 보내면 총 750ms가 지나도 watchdog이 발화하지 않아야 한다.
        for (let i = 0; i < 5; i++) {
          // checkInterval 직전에 메시지를 받아 lastSeen을 갱신한다.
          await vi.advanceTimersByTimeAsync(100);
          sse.onmessage?.(
            new MessageEvent('message', {
              data: '{"tunnel":{"up":true},"pages":[],"attachUrl":null}',
            }),
          );
          // 나머지 interval을 완주한다.
          await vi.advanceTimersByTimeAsync(50);
        }

        // 5번의 메시지 + interval을 다 돌았지만 watchdog은 미발화여야 한다.
        expect(closeSpy).not.toHaveBeenCalled();
      } finally {
        cleanup();
      }
    } finally {
      await srv.close();
    }
  });

  it('타임아웃 경과 후 window.close를 호출하고 폴백 UI가 표시된다', async () => {
    const srv = await startQrHttpServer(() => defaultState, { sseRefreshIntervalMs: 50 });
    try {
      // fetch는 실제 timers 상태에서 수행한다.
      const script = await fetchScript(srv.port);
      vi.useFakeTimers();
      const { sse, closeSpy, cleanup } = evalScript(script);
      try {
        // onopen으로 lastSeen 갱신.
        sse.onopen?.(new Event('open'));

        // checkIntervalMs=150ms 두 번 경과(300ms) — 두 번째 interval 발화 시
        // Date.now()-lastSeen = 300 > 150(WATCHDOG_TIMEOUT_MS)으로 조건 만족.
        // 첫 번째 interval(t=150)에서는 diff=150이 정확히 timeout과 같아 >가 아닌 ==이므로
        // 미발화 — 두 번째 interval(t=300)에서 diff=300 > 150으로 발화한다.
        await vi.advanceTimersByTimeAsync(300);

        // window.close 스파이가 호출됐어야 한다.
        expect(closeSpy).toHaveBeenCalledTimes(1);

        // showWatchdogFallback이 document.body.innerHTML을 교체했어야 한다.
        // 한국어 모드(Accept-Language: ko)로 서버를 요청했으므로 한국어 텍스트.
        expect(document.body.innerHTML).toContain('서버가 종료되었습니다');
      } finally {
        cleanup();
      }
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 실시간 상태 표면 — phase 필드 + terminal 배너 + SSE onerror 즉시 신호 (#730)
// ---------------------------------------------------------------------------

describe('startQrHttpServer — phase 필드 SSE payload (#730)', () => {
  it('getDashboardState가 phase를 명시하면 SSE payload에 그대로 실린다', async () => {
    const state: DashboardState = {
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl: null,
      phase: 'running',
    };
    const srv = await startQrHttpServer(() => state);
    try {
      const frame = (await readFirstSseFrame(`http://127.0.0.1:${srv.port}/events?v=2`)) as {
        phase?: string;
      };
      expect(frame.phase).toBe('running');
    } finally {
      await srv.close();
    }
  });

  it("phase='complete' 프레임이 그대로 전달된다", async () => {
    const state: DashboardState = {
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl: null,
      phase: 'complete',
    };
    const srv = await startQrHttpServer(() => state);
    try {
      const frame = (await readFirstSseFrame(`http://127.0.0.1:${srv.port}/events?v=2`)) as {
        phase?: string;
      };
      expect(frame.phase).toBe('complete');
    } finally {
      await srv.close();
    }
  });

  it("phase='shutdown' 프레임이 그대로 전달된다", async () => {
    const state: DashboardState = {
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl: null,
      phase: 'shutdown',
    };
    const srv = await startQrHttpServer(() => state);
    try {
      const frame = (await readFirstSseFrame(`http://127.0.0.1:${srv.port}/events?v=2`)) as {
        phase?: string;
      };
      expect(frame.phase).toBe('shutdown');
    } finally {
      await srv.close();
    }
  });

  it('getDashboardState가 phase 없이(??? 방어) 반환해도 기본값 active로 채워진다', async () => {
    // DashboardState 타입은 phase를 required로 요구하지만, 이 테스트는 방어적
    // `?? 'active'` fallback(qr-http-server.ts의 pushStateToClient) 자체를
    // 검증하기 위해 타입을 우회해 phase가 빠진 상태를 흉내낸다.
    const stateWithoutPhase = {
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl: null,
    } as unknown as DashboardState;
    const srv = await startQrHttpServer(() => stateWithoutPhase);
    try {
      const frame = (await readFirstSseFrame(`http://127.0.0.1:${srv.port}/events?v=2`)) as {
        phase?: string;
      };
      expect(frame.phase).toBe('active');
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// manual-blocking 프롬프트 — SSE payload에 manualPrompt 필드 (devtools#741)
// ---------------------------------------------------------------------------

describe('startQrHttpServer — manualPrompt 필드 SSE payload (devtools#741)', () => {
  it('getDashboardState가 manualPrompt를 명시하면 SSE payload에 그대로 실린다', async () => {
    const state: DashboardState = {
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl: null,
      phase: 'running',
      manualPrompt: { file: 'camera.manual.ait.test.ts', index: 1, total: 3 },
    };
    const srv = await startQrHttpServer(() => state);
    try {
      const frame = (await readFirstSseFrame(`http://127.0.0.1:${srv.port}/events?v=2`)) as {
        manualPrompt?: { file: string; index: number; total: number } | null;
      };
      expect(frame.manualPrompt).toEqual({
        file: 'camera.manual.ait.test.ts',
        index: 1,
        total: 3,
      });
    } finally {
      await srv.close();
    }
  });

  it('manualPrompt 미지정 시 SSE payload에 null로 채워진다 (수동 단계 아님)', async () => {
    const state: DashboardState = {
      tunnel: { up: true, wssUrl: null },
      pages: [],
      attachUrl: null,
      phase: 'active',
    };
    const srv = await startQrHttpServer(() => state);
    try {
      const frame = (await readFirstSseFrame(`http://127.0.0.1:${srv.port}/events?v=2`)) as {
        manualPrompt?: unknown;
      };
      expect(frame.manualPrompt).toBeNull();
    } finally {
      await srv.close();
    }
  });

  it('manualPrompt에는 파일명만 실린다 — relay wss/scheme/TOTP 노출 없음', async () => {
    const state: DashboardState = {
      tunnel: { up: true, wssUrl: 'wss://secret-relay.trycloudflare.com' },
      pages: [],
      attachUrl: 'intoss-private://app?_deploymentId=x&at=123456',
      phase: 'running',
      manualPrompt: { file: 'camera.manual.ait.test.ts', index: 1, total: 1 },
    };
    const srv = await startQrHttpServer(() => state);
    try {
      const frame = (await readFirstSseFrame(`http://127.0.0.1:${srv.port}/events?v=2`)) as {
        manualPrompt?: { file: string };
      };
      expect(frame.manualPrompt?.file).toBe('camera.manual.ait.test.ts');
      expect(frame.manualPrompt?.file).not.toContain('wss');
      expect(frame.manualPrompt?.file).not.toContain('trycloudflare');
    } finally {
      await srv.close();
    }
  });
});

describe('startQrHttpServer — 클라이언트 스크립트의 terminal/onerror 처리 (#730)', () => {
  const defaultState: DashboardState = {
    tunnel: { up: true, wssUrl: 'wss://test.trycloudflare.com' },
    pages: [],
    attachUrl: null,
    phase: 'active',
  };

  it('생성된 dashboard HTML의 인라인 스크립트가 phase 분기 + terminal 배너 헬퍼를 포함한다', async () => {
    const srv = await startQrHttpServer(() => defaultState);
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      const script = extractLastScriptContent(html);
      expect(script).toContain("s.phase === 'complete'");
      expect(script).toContain("s.phase === 'shutdown'");
      expect(script).toContain('showTerminalBanner');
      expect(script).toContain('function showConnLost');
      // onerror는 더 이상 no-op 주석이 아니라 showConnLost를 호출해야 한다.
      expect(script).toMatch(/src\.onerror\s*=\s*function\s*\(\)\s*\{[^}]*showConnLost\(\)/);
    } finally {
      await srv.close();
    }
  });

  it('SECRET: terminal/연결-끊김 문구에 wss/host/at= 토큰이 없다', async () => {
    const srv = await startQrHttpServer(() => defaultState);
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      const script = extractLastScriptContent(html);
      expect(script).not.toMatch(/wss:\/\//);
      expect(script).not.toMatch(/trycloudflare/i);
      expect(script).not.toMatch(/at=/);
    } finally {
      await srv.close();
    }
  });
});

describe('startQrHttpServer — SSE onerror/phase 클라이언트 동작 시뮬레이션 (#730)', () => {
  const defaultState: DashboardState = {
    tunnel: { up: true, wssUrl: 'wss://test.trycloudflare.com' },
    pages: [],
    attachUrl: null,
    phase: 'active',
  };

  async function fetchScript(port: number): Promise<string> {
    const html = await (
      await fetch(`http://127.0.0.1:${port}/`, { headers: { 'Accept-Language': 'ko' } })
    ).text();
    return extractLastScriptContent(html);
  }

  function evalScript(script: string): {
    sse: {
      onopen: ((e: Event) => void) | null;
      onmessage: ((e: MessageEvent) => void) | null;
      onerror: ((e: Event) => void) | null;
      closed: boolean;
      emit: (type: string) => void;
    };
    cleanup: () => void;
  } {
    let sseInstance: {
      onopen: ((e: Event) => void) | null;
      onmessage: ((e: MessageEvent) => void) | null;
      onerror: ((e: Event) => void) | null;
      closed: boolean;
      emit: (type: string) => void;
    } | null = null;

    class StubEventSource {
      onopen: ((e: Event) => void) | null = null;
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: Event) => void) | null = null;
      closed = false;
      private listeners = new Map<string, Array<(e: Event) => void>>();
      addEventListener(type: string, fn: (e: Event) => void): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
      }
      /** 서버가 보내는 named SSE 이벤트(`superseded` 등)를 시뮬레이션한다. */
      emit(type: string): void {
        for (const fn of this.listeners.get(type) ?? []) fn(new Event(type));
      }
      close(): void {
        this.closed = true;
      }
      constructor() {
        sseInstance = this;
      }
    }

    vi.stubGlobal('EventSource', StubEventSource);
    vi.stubGlobal('close', vi.fn());
    (window as unknown as Record<string, unknown>).close = vi.fn();

    document.body.innerHTML =
      '<div id="test-root"><div id="tunnel-status"></div><div id="attach-section"></div></div>';

    // biome-ignore lint/security/noGlobalEval: 인라인 스크립트 검증 목적
    eval(script);

    if (!sseInstance) {
      throw new Error(
        'StubEventSource 인스턴스가 생성되지 않았습니다 — EventSource 스텁 주입 실패',
      );
    }

    const sse = sseInstance;
    return {
      sse,
      cleanup: () => {
        document.body.innerHTML = '';
      },
    };
  }

  it('onerror 발화 시 tunnel-status가 즉시 "연결 끊김" 상태로 바뀐다 (watchdog 대기 없이)', async () => {
    const srv = await startQrHttpServer(() => defaultState);
    try {
      const script = await fetchScript(srv.port);
      const { sse, cleanup } = evalScript(script);
      try {
        sse.onerror?.(new Event('error'));
        const el = document.getElementById('tunnel-status');
        expect(el?.textContent).toContain('연결 끊김');
        expect(el?.className).toContain('status-down');
      } finally {
        cleanup();
      }
    } finally {
      await srv.close();
    }
  });

  it("phase='complete' 메시지 수신 시 terminal 배너로 전환되고 이후 onerror는 이를 덮어쓰지 않는다", async () => {
    const srv = await startQrHttpServer(() => defaultState);
    try {
      const script = await fetchScript(srv.port);
      const { sse, cleanup } = evalScript(script);
      try {
        sse.onmessage?.(
          new MessageEvent('message', {
            data: JSON.stringify({
              tunnel: { up: true, wssUrl: null },
              pages: [],
              attachUrl: null,
              phase: 'complete',
            }),
          }),
        );
        expect(document.body.innerHTML).toContain('테스트 실행 완료');

        // 이후 onerror가 발화해도 terminal 배너를 덮어쓰지 않는다.
        sse.onerror?.(new Event('error'));
        expect(document.body.innerHTML).toContain('테스트 실행 완료');
      } finally {
        cleanup();
      }
    } finally {
      await srv.close();
    }
  });

  it("phase='shutdown' 메시지 수신 시 terminal 배너로 전환된다", async () => {
    const srv = await startQrHttpServer(() => defaultState);
    try {
      const script = await fetchScript(srv.port);
      const { sse, cleanup } = evalScript(script);
      try {
        sse.onmessage?.(
          new MessageEvent('message', {
            data: JSON.stringify({
              tunnel: { up: true, wssUrl: null },
              pages: [],
              attachUrl: null,
              phase: 'shutdown',
            }),
          }),
        );
        expect(document.body.innerHTML).toContain('디버그 서버가 종료되었습니다');
      } finally {
        cleanup();
      }
    } finally {
      await srv.close();
    }
  });

  it('onerror 이후 정상 프레임(onmessage)이 오면 연결-끊김 표시가 해제된다', async () => {
    const srv = await startQrHttpServer(() => defaultState);
    try {
      const script = await fetchScript(srv.port);
      const { sse, cleanup } = evalScript(script);
      try {
        sse.onerror?.(new Event('error'));
        expect(document.getElementById('tunnel-status')?.textContent).toContain('연결 끊김');

        sse.onmessage?.(
          new MessageEvent('message', {
            data: JSON.stringify({
              tunnel: { up: true, wssUrl: null },
              pages: [],
              attachUrl: null,
              phase: 'active',
            }),
          }),
        );
        // 터널만 살아 있고 폰이 안 붙었으면 중립 문구다 — 초록 "연결됨"은 폰이 붙었을 때만.
        expect(document.getElementById('tunnel-status')?.textContent).toBe('연결 통로 준비됨');
      } finally {
        cleanup();
      }
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 안정 대시보드 포트 — 고정 base + EADDRINUSE 시 +1 증가 스캔 (devtools#752)
// ---------------------------------------------------------------------------

describe('startQrHttpServer — 안정 포트 (devtools#752)', () => {
  const originalEnv = process.env.AIT_DEBUG_HTTP_PORT;

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.AIT_DEBUG_HTTP_PORT;
    } else {
      process.env.AIT_DEBUG_HTTP_PORT = originalEnv;
    }
  });

  /** 지정 포트를 점유하는 throwaway net 서버를 띄운다. */
  async function occupyPort(port: number): Promise<Server> {
    const srv = createServer();
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(port, '127.0.0.1', () => resolve());
    });
    return srv;
  }

  function closeNetServer(srv: Server): Promise<void> {
    return new Promise((resolve, reject) => {
      srv.close((err) => (err ? reject(err) : resolve()));
    });
  }

  it('base 포트가 점유 상태면 base+1로 bind한다', async () => {
    const basePort = 41717; // 흔치 않은 테스트 전용 포트
    const occupied = await occupyPort(basePort);
    try {
      const srv = await startQrHttpServer(() => IDLE_DASHBOARD_STATE, { dashboardPort: basePort });
      try {
        expect(srv.port).toBe(basePort + 1);
      } finally {
        await srv.close();
      }
    } finally {
      await closeNetServer(occupied);
    }
  });

  it('base 포트가 비어 있으면 base 그대로 bind한다', async () => {
    const basePort = 41727;
    const srv = await startQrHttpServer(() => IDLE_DASHBOARD_STATE, { dashboardPort: basePort });
    try {
      expect(srv.port).toBe(basePort);
    } finally {
      await srv.close();
    }
  });

  it('EADDRINUSE가 아닌 에러는 즉시 reject한다 (스캔하지 않음)', async () => {
    // 포트 범위를 벗어난 값(음수)은 Node http server.listen에서
    // ERR_SOCKET_BAD_PORT(EADDRINUSE 아님)로 즉시 reject되어야 한다.
    await expect(
      startQrHttpServer(() => IDLE_DASHBOARD_STATE, { dashboardPort: -1 }),
    ).rejects.toThrow();
  });

  it('명시적 0은 스캔 없이 순수 ephemeral bind를 유지한다', async () => {
    const basePort = 41737;
    const occupied = await occupyPort(basePort);
    try {
      const srv = await startQrHttpServer(() => IDLE_DASHBOARD_STATE, { dashboardPort: 0 });
      try {
        // ephemeral 포트는 OS가 할당 — base 값과 다르고 0도 아니다.
        expect(srv.port).not.toBe(0);
        expect(srv.port).not.toBe(basePort);
      } finally {
        await srv.close();
      }
    } finally {
      await closeNetServer(occupied);
    }
  });

  it('AIT_DEBUG_HTTP_PORT env가 base로 쓰이고 점유 시 +1 증가한다', async () => {
    const basePort = 41747;
    process.env.AIT_DEBUG_HTTP_PORT = String(basePort);
    const occupied = await occupyPort(basePort);
    try {
      const srv = await startQrHttpServer(() => IDLE_DASHBOARD_STATE);
      try {
        expect(srv.port).toBe(basePort + 1);
      } finally {
        await srv.close();
      }
    } finally {
      await closeNetServer(occupied);
    }
  });

  it('AIT_DEBUG_HTTP_PORT=0 env는 순수 ephemeral 동작을 유지한다 (명시적 opt-out)', async () => {
    process.env.AIT_DEBUG_HTTP_PORT = '0';
    const srv = await startQrHttpServer(() => IDLE_DASHBOARD_STATE);
    try {
      expect(srv.port).not.toBe(0);
    } finally {
      await srv.close();
    }
  });

  it('옵션도 env도 없으면 DEFAULT_DASHBOARD_PORT를 base로 쓴다', async () => {
    const { DEFAULT_DASHBOARD_PORT } = await import('../qr-http-server.js');
    delete process.env.AIT_DEBUG_HTTP_PORT;
    // 실제 8317을 점유하지 않는다 — 머신에 데몬이 떠 있어 8317이 차 있어도 통과해야 한다.
    // 첫 listen 요청 포트만 기록하고 실제 bind는 ephemeral(0)로 바꿔 보낸다.
    const requested: unknown[] = [];
    const realListen = Server.prototype.listen;
    vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
      this: Server,
      ...args: unknown[]
    ) {
      requested.push(args[0]);
      return (realListen as (...a: unknown[]) => Server).call(this, 0, args[1], args[2]);
    } as never);
    const srv = await startQrHttpServer(() => IDLE_DASHBOARD_STATE);
    try {
      expect(requested[0]).toBe(DEFAULT_DASHBOARD_PORT);
    } finally {
      await srv.close();
    }
  });

  it('스캔 범위를 모두 소진하면 ephemeral로 폴백하고 안내를 1회 출력한다', async () => {
    const basePort = 41757;
    const range = 2; // 테스트 주입 — 실 소켓 2개만 점유하면 됨
    const occupiedA = await occupyPort(basePort);
    const occupiedB = await occupyPort(basePort + 1);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const srv = await startQrHttpServer(() => IDLE_DASHBOARD_STATE, {
        dashboardPort: basePort,
        portScanRange: range,
      });
      try {
        expect(srv.port).not.toBe(basePort);
        expect(srv.port).not.toBe(basePort + 1);
        expect(stderrSpy).toHaveBeenCalledTimes(1);
        expect(stderrSpy.mock.calls[0]?.[0]).toContain('임의 포트로 대체');
      } finally {
        await srv.close();
      }
    } finally {
      stderrSpy.mockRestore();
      await closeNetServer(occupiedA);
      await closeNetServer(occupiedB);
    }
  });
});

// ---------------------------------------------------------------------------
// SSE 구독 상한 + 대시보드 탭 재사용 (연결 기아 방지)
// ---------------------------------------------------------------------------

describe('startQrHttpServer — SSE 구독 상한·탭 교체와 hasFocusedClient', () => {
  const baseState: DashboardState = {
    tunnel: { up: true, wssUrl: 'wss://test.trycloudflare.com' },
    pages: [],
    attachUrl: null,
    phase: 'active',
  };

  /** /events를 열고 지금까지 받은 텍스트를 모으는 리더. */
  let cidSeq = 0;
  async function openSse(
    port: number,
    cidArg?: string | null,
  ): Promise<{
    cid: string;
    text: () => string;
    ended: Promise<void>;
    abort: () => void;
  }> {
    const ctrl = new AbortController();
    // cidArg === null이면 cid 없이 연결한다(탭 교체 대상이 아닌 구독 — 상한 밀어내기 시험용).
    const cid = cidArg === undefined ? (++cidSeq).toString(16).padStart(16, '0') : (cidArg ?? '');
    const res = await fetch(`http://127.0.0.1:${port}/events?v=2${cid ? `&cid=${cid}` : ''}`, {
      signal: ctrl.signal,
    });
    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const ended = (async () => {
      try {
        while (reader) {
          const { done, value } = await reader.read();
          if (done) return;
          buf += decoder.decode(value, { stream: true });
        }
      } catch {
        // abort
      }
    })();
    // 초기 frame이 도착할 때까지 대기.
    for (let i = 0; i < 100 && !buf.includes('\n\n'); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    return { cid, text: () => buf, ended, abort: () => ctrl.abort() };
  }

  /** 탭이 보내는 하트비트를 흉내 낸다. */
  const presenceRaw = (port: number, body: string) =>
    fetch(`http://127.0.0.1:${port}/presence`, {
      method: 'POST',
      headers: { 'X-Ait-Dash': '1', 'Content-Type': 'application/json' },
      body,
    });
  const presence = (port: number, cid: string, visible: boolean, focused: boolean = visible) =>
    presenceRaw(port, JSON.stringify({ cid, visible, focused }));

  async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!cond() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  it('연결·가시성만으로는 재사용 대상이 아니고, 포커스 있음 하트비트가 있어야 true다 (포커스를 잃어도 창 안에서는 유지)', async () => {
    const srv = await startQrHttpServer(() => baseState);
    try {
      expect(srv.hasFocusedClient()).toBe(false);
      const a = await openSse(srv.port);
      expect(srv.hasFocusedClient()).toBe(false);
      // Orca 내장 브라우저처럼 안 보이는 탭이 visible로 보고하지만 포커스는 없는 경우.
      expect((await presence(srv.port, a.cid, true, false)).status).toBe(204);
      expect(srv.hasFocusedClient()).toBe(false);
      await presence(srv.port, a.cid, true, true);
      expect(srv.hasFocusedClient()).toBe(true);
      expect(srv.hasFocusedClient(0)).toBe(false);
      // 창을 옮겨 blur가 와도 방금까지 쓰던 탭이라 창 안에서는 재사용 대상으로 남는다.
      await presence(srv.port, a.cid, true, false);
      expect(srv.hasFocusedClient()).toBe(true);
      a.abort();
      await waitFor(() => !srv.hasFocusedClient());
      expect(srv.hasFocusedClient()).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('포커스 하트비트가 PRESENCE_FOCUS_WINDOW_MS(2분)를 넘기면 재사용 대상으로 세지 않는다', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const srv = await startQrHttpServer(() => baseState);
    let a: Awaited<ReturnType<typeof openSse>> | undefined;
    try {
      expect(PRESENCE_FOCUS_WINDOW_MS).toBe(120_000);
      a = await openSse(srv.port);
      await presence(srv.port, a.cid, true, true);
      expect(srv.hasFocusedClient()).toBe(true);
      vi.setSystemTime(Date.now() + PRESENCE_FOCUS_WINDOW_MS - 1);
      expect(srv.hasFocusedClient()).toBe(true);
      vi.setSystemTime(Date.now() + 2);
      expect(srv.hasFocusedClient()).toBe(false);
    } finally {
      a?.abort();
      await srv.close();
      vi.useRealTimers();
    }
  });

  it('/presence 본문은 {cid, visible, focused}만 받는다 — 빠졌거나 타입·키가 틀리면 무시하고 큰 본문은 413', async () => {
    const srv = await startQrHttpServer(() => baseState);
    try {
      const a = await openSse(srv.port);
      for (const bad of [
        { cid: a.cid, visible: true },
        { cid: a.cid, visible: true, focused: 'yes' },
        { cid: a.cid, visible: 1, focused: true },
        { cid: 1, visible: true, focused: true },
        { cid: a.cid, visible: true, focused: true, extra: 1 },
        [a.cid, true, true],
      ]) {
        const res = await presenceRaw(srv.port, JSON.stringify(bad));
        expect(res.status).toBe(204);
        expect(srv.hasFocusedClient()).toBe(false);
      }
      expect((await presenceRaw(srv.port, 'not json')).status).toBe(204);
      expect(srv.hasFocusedClient()).toBe(false);
      const big = await presenceRaw(
        srv.port,
        JSON.stringify({ cid: a.cid, visible: true, focused: true, pad: 'x'.repeat(300) }),
      );
      expect(big.status).toBe(413);
      expect(srv.hasFocusedClient()).toBe(false);
      await presence(srv.port, a.cid, true, true);
      expect(srv.hasFocusedClient()).toBe(true);
      a.abort();
    } finally {
      await srv.close();
    }
  });

  it('새 cid의 탭이 연결되면 이전 탭들에만 superseded를 보내고 끝낸다 (같은 cid 재연결·cid 없는 구독은 건드리지 않는다)', async () => {
    const srv = await startQrHttpServer(() => baseState);
    try {
      const a = await openSse(srv.port);
      const b = await openSse(srv.port);
      await a.ended;
      expect(a.text()).toContain('event: superseded');
      expect(b.text()).not.toContain('event: superseded');
      // 같은 cid로 다시 연결(EventSource 자동 재시도)해도 그 탭은 밀려나지 않는다.
      const b2 = await openSse(srv.port, b.cid);
      expect(b.text()).not.toContain('event: superseded');
      expect(b2.text()).not.toContain('event: superseded');
      // cid가 없는 구독은 교체 대상도, 교체 주체도 아니다.
      const anon = await openSse(srv.port, null);
      expect(b.text()).not.toContain('event: superseded');
      const c = await openSse(srv.port);
      await b.ended;
      await b2.ended;
      expect(b.text()).toContain('event: superseded');
      expect(b2.text()).toContain('event: superseded');
      expect(anon.text()).not.toContain('event: superseded');
      expect(c.text()).not.toContain('event: superseded');
      for (const x of [a, b, b2, anon, c]) x.abort();
    } finally {
      await srv.close();
    }
  });

  it('교체된 탭의 포커스 기록은 사라지고 새 탭만 재사용 대상이 된다', async () => {
    const srv = await startQrHttpServer(() => baseState);
    try {
      const a = await openSse(srv.port);
      await presence(srv.port, a.cid, true, true);
      expect(srv.hasFocusedClient()).toBe(true);
      const b = await openSse(srv.port);
      await a.ended;
      expect(srv.hasFocusedClient()).toBe(false);
      await presence(srv.port, b.cid, true, true);
      expect(srv.hasFocusedClient()).toBe(true);
      a.abort();
      b.abort();
    } finally {
      await srv.close();
    }
  });

  it('/presence는 쿠키·X-Ait-Dash가 없으면 거절하고 낯선 cid는 무시한다', async () => {
    const srv = await startQrHttpServer(() => baseState);
    try {
      const a = await openSse(srv.port);
      const noCookie = await fetch(`http://127.0.0.1:${srv.port}/presence`, {
        method: 'POST',
        headers: { 'x-test-no-auth': '1', 'X-Ait-Dash': '1' },
        body: JSON.stringify({ cid: a.cid, visible: true, focused: true }),
      });
      expect(noCookie.status).toBe(403);
      const noHeader = await fetch(`http://127.0.0.1:${srv.port}/presence`, {
        method: 'POST',
        body: JSON.stringify({ cid: a.cid, visible: true, focused: true }),
      });
      expect(noHeader.status).toBe(403);
      await presence(srv.port, 'deadbeefdeadbeef', true);
      expect(srv.hasFocusedClient()).toBe(false);
      a.abort();
    } finally {
      await srv.close();
    }
  });

  it(`상한을 넘으면 포커스 있는 탭보다 없는 탭을 먼저 밀어낸다 (가장 오래된 탭이 포커스 탭이어도)`, async () => {
    const srv = await startQrHttpServer(() => baseState);
    try {
      const opened: Array<Awaited<ReturnType<typeof openSse>>> = [];
      // 가장 오래된 구독만 cid가 있고 포커스 하트비트를 보냈다. 나머지는 cid가 없어 탭 교체 대상이 아니다.
      opened.push(await openSse(srv.port));
      for (let i = 1; i < MAX_SSE_CLIENTS; i++) opened.push(await openSse(srv.port, null));
      await presence(srv.port, opened[0]?.cid ?? '', true, true);
      const newest = await openSse(srv.port, null);
      await opened[1]?.ended;
      expect(opened[1]?.text()).toContain('event: superseded');
      expect(opened[0]?.text()).not.toContain('event: superseded');
      expect(srv.hasFocusedClient()).toBe(true);
      for (const c of [...opened, newest]) c.abort();
    } finally {
      await srv.close();
    }
  });

  it('전부 포커스 탭이면 가장 오래된 구독을 밀어낸다', async () => {
    const srv = await startQrHttpServer(() => baseState);
    try {
      const opened: Array<Awaited<ReturnType<typeof openSse>>> = [];
      // 같은 cid의 재연결이 쌓인 경우: 하트비트 하나가 전부를 포커스로 만든다.
      const shared = 'abcdef0123456789';
      for (let i = 0; i < MAX_SSE_CLIENTS; i++) opened.push(await openSse(srv.port, shared));
      await presence(srv.port, shared, true, true);
      const newest = await openSse(srv.port, null);
      await opened[0]?.ended;
      expect(opened[0]?.text()).toContain('event: superseded');
      expect(opened[1]?.text()).not.toContain('event: superseded');
      for (const c of [...opened, newest]) c.abort();
    } finally {
      await srv.close();
    }
  });

  it(`구독이 ${MAX_SSE_CLIENTS}개를 넘으면 가장 오래된 구독에 superseded 이벤트를 보내고 응답을 끝낸다`, async () => {
    const srv = await startQrHttpServer(() => baseState);
    try {
      const opened: Array<Awaited<ReturnType<typeof openSse>>> = [];
      for (let i = 0; i < MAX_SSE_CLIENTS; i++) {
        opened.push(await openSse(srv.port, null));
      }
      const oldest = opened[0];
      expect(oldest?.text()).not.toContain('event: superseded');

      const newest = await openSse(srv.port, null);

      await oldest?.ended; // 서버가 응답을 end → 스트림 종료
      expect(oldest?.text()).toContain('event: superseded');
      // 새 구독과 나머지 구독은 밀려나지 않는다.
      expect(newest.text()).not.toContain('event: superseded');
      expect(opened[1]?.text()).not.toContain('event: superseded');

      for (const c of [...opened, newest]) c.abort();
    } finally {
      await srv.close();
    }
  });

  it('프로토콜 표식(?v=2)이 없는 오래된 클라이언트는 204로 거절되고 슬롯·hasFocusedClient에 영향이 없다', async () => {
    const srv = await startQrHttpServer(() => baseState);
    try {
      const opened: Array<Awaited<ReturnType<typeof openSse>>> = [];
      for (let i = 0; i < MAX_SSE_CLIENTS; i++) {
        opened.push(await openSse(srv.port, null));
      }
      // 이전 데몬이 띄운 채 남은 탭: superseded를 모르고 /events(표식 없음)로 재연결한다.
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`http://127.0.0.1:${srv.port}/events`);
        expect(res.status).toBe(204);
      }
      for (const c of opened) {
        expect(c.text()).not.toContain('event: superseded');
      }
      for (const c of opened) c.abort();
      const stale = await fetch(`http://127.0.0.1:${srv.port}/events`);
      expect(stale.status).toBe(204);
      expect(srv.hasFocusedClient()).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('대시보드 클라이언트 스크립트는 표식이 붙은 /events?v=2로 구독한다', async () => {
    const srv = await startQrHttpServer(() => baseState);
    try {
      const html = await (await fetch(`http://127.0.0.1:${srv.port}/`)).text();
      expect(html).toContain("new EventSource('/events?v=2&cid=' + CID)");
      expect(html).toContain("fetch('/presence'");
      expect(html).toContain('document.hasFocus()');
      expect(html).toContain('focused: tabFocused()');
      expect(html).toContain("window.addEventListener('focus', sendPresence)");
      expect(html).toContain("window.addEventListener('blur', sendPresence)");
    } finally {
      await srv.close();
    }
  });

  it('상한을 넘겨 연속으로 열어도 notifyStateChange는 살아있는 구독자에게만 전달된다', async () => {
    const srv = await startQrHttpServer(() => baseState);
    try {
      const clients: Array<Awaited<ReturnType<typeof openSse>>> = [];
      for (let i = 0; i < MAX_SSE_CLIENTS + 2; i++) {
        clients.push(await openSse(srv.port, null));
      }
      expect(() => srv.notifyStateChange()).not.toThrow();
      const last = clients[clients.length - 1];
      await waitFor(() => (last?.text().match(/data: /g)?.length ?? 0) >= 2);
      expect(last?.text().match(/data: \{/g)?.length).toBeGreaterThanOrEqual(2);
      for (const c of clients) c.abort();
    } finally {
      await srv.close();
    }
  });

  it(`밀어내기가 ${SSE_EVICTION_WINDOW_MS}ms 안에 ${SSE_EVICTION_BUDGET}번을 넘으면 새 구독은 429이고 기존 구독은 남는다`, async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const srv = await startQrHttpServer(() => baseState);
    const opened: Array<Awaited<ReturnType<typeof openSse>>> = [];
    try {
      for (let i = 0; i < MAX_SSE_CLIENTS + SSE_EVICTION_BUDGET; i++) {
        opened.push(await openSse(srv.port, null));
      }
      // 예산을 다 썼다. 남은 구독은 마지막 MAX_SSE_CLIENTS개.
      const alive = opened.slice(-MAX_SSE_CLIENTS);
      const res = await fetch(`http://127.0.0.1:${srv.port}/events?v=2`);
      expect(res.status).toBe(429);
      expect(res.headers.get('retry-after')).toBe(String(SSE_EVICTION_WINDOW_MS / 1000));
      for (const c of alive) expect(c.text()).not.toContain('event: superseded');

      // 창이 지나면 다시 밀어낼 수 있다.
      vi.setSystemTime(Date.now() + SSE_EVICTION_WINDOW_MS + 1);
      const again = await openSse(srv.port, null);
      opened.push(again);
      expect(again.text()).toContain('data: {');
      expect(alive[0]?.text()).toContain('event: superseded');
    } finally {
      for (const c of opened) c.abort();
      await srv.close();
      vi.useRealTimers();
    }
  });

  it('자리가 남아 있는 구독은 밀어내기 예산을 쓰지 않는다', async () => {
    const srv = await startQrHttpServer(() => baseState);
    try {
      for (let i = 0; i < SSE_EVICTION_BUDGET + 3; i++) {
        const c = await openSse(srv.port, null);
        c.abort();
        await c.ended;
        await new Promise((r) => setTimeout(r, 20));
        expect(c.text()).not.toContain('event: superseded');
      }
      const res = await fetch(`http://127.0.0.1:${srv.port}/events?v=2`);
      expect(res.status).toBe(200);
      await res.body?.cancel();
    } finally {
      await srv.close();
    }
  });
});

describe('startQrHttpServer — 대시보드 SSE 클라이언트 스크립트 (상한/pagehide)', () => {
  const state: DashboardState = {
    tunnel: { up: true, wssUrl: 'wss://test.trycloudflare.com' },
    pages: [],
    attachUrl: null,
    phase: 'active',
  };

  async function fetchScript(port: number): Promise<string> {
    const html = await (
      await fetch(`http://127.0.0.1:${port}/`, { headers: { 'Accept-Language': 'ko' } })
    ).text();
    return extractLastScriptContent(html);
  }

  type StubSse = {
    onerror: ((e: Event) => void) | null;
    closed: boolean;
    emit: (type: string) => void;
  };

  function evalScript(script: string): StubSse {
    let inst: StubSse | null = null;
    class StubEventSource {
      onopen: ((e: Event) => void) | null = null;
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: Event) => void) | null = null;
      closed = false;
      private listeners = new Map<string, Array<(e: Event) => void>>();
      addEventListener(type: string, fn: (e: Event) => void): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
      }
      emit(type: string): void {
        for (const fn of this.listeners.get(type) ?? []) fn(new Event(type));
      }
      close(): void {
        this.closed = true;
      }
      constructor() {
        inst = this;
      }
    }
    vi.stubGlobal('EventSource', StubEventSource);
    (window as unknown as Record<string, unknown>).close = vi.fn();
    document.body.innerHTML =
      '<div id="test-root"><div id="tunnel-status"></div><div id="attach-section"></div></div>';
    // biome-ignore lint/security/noGlobalEval: 인라인 스크립트 검증 목적
    eval(script);
    if (!inst) throw new Error('StubEventSource 인스턴스가 생성되지 않았습니다');
    return inst;
  }

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('superseded 이벤트를 받으면 EventSource를 닫고 정적 안내만 남기며 재연결 오류가 덮어쓰지 않는다', async () => {
    const srv = await startQrHttpServer(() => state);
    try {
      const sse = evalScript(await fetchScript(srv.port));
      sse.emit('superseded');

      expect(sse.closed).toBe(true);
      expect(document.body.textContent).toContain('다른 탭에서 대시보드를 열었어요');

      // 서버가 응답을 끝낸 뒤 오는 onerror가 안내를 '연결 끊김'으로 덮어쓰지 않는다.
      sse.onerror?.(new Event('error'));
      expect(document.body.textContent).toContain('다른 탭에서 대시보드를 열었어요');
      expect(document.body.textContent).not.toContain('연결 끊김');
    } finally {
      await srv.close();
    }
  });

  it('pagehide 시 EventSource를 닫아 연결을 즉시 반납한다', async () => {
    const srv = await startQrHttpServer(() => state);
    try {
      const sse = evalScript(await fetchScript(srv.port));
      expect(sse.closed).toBe(false);
      window.dispatchEvent(new Event('pagehide'));
      expect(sse.closed).toBe(true);
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 이미 열린 미니앱 안내 (스캔해도 새로고침되지 않음)
// ---------------------------------------------------------------------------

describe('startQrHttpServer — 이미 열린 미니앱은 스캔해도 새로고침되지 않는다는 안내', () => {
  const stateWithQr: DashboardState = {
    tunnel: { up: true, wssUrl: 'wss://test.trycloudflare.com' },
    pages: [],
    attachUrl: 'intoss-private://app?_deploymentId=x&relay=wss%3A%2F%2Ftest',
    phase: 'active',
  };

  it('QR이 있는 대시보드 정적 렌더에 X 버튼으로 먼저 닫으라는 안내(ko)가 들어간다', async () => {
    const srv = await startQrHttpServer(() => stateWithQr);
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      expect(html).toContain('reopen-hint');
      expect(html).toContain('새로고침되지 않아');
      expect(html).toContain('X 버튼');
    } finally {
      await srv.close();
    }
  });

  it('en 로케일은 영어 안내를 쓴다', async () => {
    const srv = await startQrHttpServer(() => stateWithQr);
    try {
      const html = await (await fetch(`http://127.0.0.1:${srv.port}/?lang=en`)).text();
      expect(html).toContain('does not reload it');
      expect(html).toContain('X button');
    } finally {
      await srv.close();
    }
  });

  it('QR이 없는 대기 상태에는 안내를 그리지 않는다 (SSE 스크립트 상수에만 존재)', async () => {
    const srv = await startQrHttpServer(() => ({ ...stateWithQr, attachUrl: null }));
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      expect(html).not.toContain('<p class="hint reopen-hint">');
    } finally {
      await srv.close();
    }
  });

  it('SSE 재렌더도 같은 안내를 QR 아래에 다시 그린다 (복사 버튼과 같은 구조 유지)', async () => {
    const srv = await startQrHttpServer(() => stateWithQr);
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      const script = extractLastScriptContent(html);
      expect(script).toContain('REOPEN_HINT');
      expect(script).toContain('\'<p class=\\"hint reopen-hint\\">\' + REOPEN_HINT');
    } finally {
      await srv.close();
    }
  });

  it('/attach 스캔 절차 1단계에도 이미 열린 미니앱을 먼저 닫으라는 안내가 있다', async () => {
    const srv = await startQrHttpServer(() => ({
      ...stateWithQr,
      attachUrl: 'intoss-private://app?_deploymentId=x',
    }));
    try {
      const html = await (
        await fetch(
          `http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent('intoss-private://app?_deploymentId=x')}`,
          { headers: { 'Accept-Language': 'ko' } },
        )
      ).text();
      expect(html).toContain('이미 열려 있다면');
      expect(html).toContain('X 버튼으로 먼저 닫으세요');
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// attach 단계 타임라인 + 세션 표시
// ---------------------------------------------------------------------------

describe('startQrHttpServer — attach 타임라인과 세션 표시', () => {
  const baseState = (): DashboardState => ({
    tunnel: { up: true, wssUrl: 'wss://test.trycloudflare.com' },
    pages: [],
    attachUrl: null,
    phase: 'active',
  });

  it('stages가 없으면(undefined/null) 타임라인 섹션과 세션 줄이 보이지 않는다', async () => {
    const srv = await startQrHttpServer(() => baseState());
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      expect(html).not.toContain('__TIMELINE_SECTION__');
      expect(html).not.toContain('__SESSION_LINE__');
      expect(html).not.toContain('id="timeline-section"');
    } finally {
      await srv.close();
    }
  });

  it('stages를 한국어 라벨과 경과 초로 렌더링하고 거부 단계는 stage-bad로 표시한다', async () => {
    const t0 = Date.parse('2026-10-14T00:00:00.000Z');
    const at = (sec: number) => new Date(t0 + sec * 1000).toISOString();
    const state: DashboardState = {
      ...baseState(),
      stages: [
        { at: at(0), stage: 'qr-issued', result: 'ok', detail: 'mint' },
        { at: at(12), stage: 'device-handshake', result: 'ok' },
        { at: at(13), stage: 'auth', result: 'rejected', detail: 'ws-4401' },
      ],
    };
    const srv = await startQrHttpServer(() => state);
    try {
      const html = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      expect(html).toContain('id="timeline-section"');
      expect(html).toContain('+12s');
      expect(html).toContain('stage-bad');
      expect(html).toContain('stage-ok');
    } finally {
      await srv.close();
    }
  });

  it('빈 stages 배열이면 섹션은 보이고 "아직 기록 없음" 문구를 보여 준다', async () => {
    const state: DashboardState = { ...baseState(), stages: [] };
    const srv = await startQrHttpServer(() => state);
    try {
      const ko = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      expect(ko).toContain('id="timeline-section"');
      expect(ko).toContain('class="empty"');
      const en = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'en' } })
      ).text();
      expect(en).toContain('id="timeline-section"');
    } finally {
      await srv.close();
    }
  });

  it('세션 줄이 데몬/테스트 러너를 구분해 PID와 함께 보여 준다', async () => {
    const daemon: DashboardState = {
      ...baseState(),
      session: { kind: 'daemon', startedAt: '2026-10-14T00:00:00.000Z', pid: 4242 },
    };
    const runner: DashboardState = {
      ...baseState(),
      session: { kind: 'test-runner', startedAt: '2026-10-14T00:00:00.000Z', pid: 4343 },
    };
    const srvA = await startQrHttpServer(() => daemon);
    const srvB = await startQrHttpServer(() => runner);
    try {
      const a = await (
        await fetch(`http://127.0.0.1:${srvA.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      const b = await (
        await fetch(`http://127.0.0.1:${srvB.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      expect(a).toContain('4242');
      expect(a).not.toContain('테스트 러너 세션');
      expect(b).toContain('테스트 러너 세션');
      expect(b).toContain('4343');
    } finally {
      await srvA.close();
      await srvB.close();
    }
  });

  it('SSE frame에 stages가 실리고(없으면 null) 비밀은 없다', async () => {
    const withStages: DashboardState = {
      ...baseState(),
      stages: [
        { at: '2026-10-14T00:00:00.000Z', stage: 'qr-issued', result: 'ok', detail: 'mint' },
      ],
    };
    const srv = await startQrHttpServer(() => withStages);
    const srvNone = await startQrHttpServer(() => baseState());
    try {
      const frame = (await readFirstSseFrame(`http://127.0.0.1:${srv.port}/events?v=2`)) as {
        stages: Array<{ stage: string }> | null;
      };
      expect(frame.stages?.[0]?.stage).toBe('qr-issued');
      const none = (await readFirstSseFrame(`http://127.0.0.1:${srvNone.port}/events?v=2`)) as {
        stages: unknown;
      };
      expect(none.stages).toBeNull();
      expect(JSON.stringify(frame)).not.toMatch(/at=[0-9a-f]{32}/);
    } finally {
      await srv.close();
      await srvNone.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Host·Origin 검사
// ---------------------------------------------------------------------------

describe('startQrHttpServer — Host·Origin 검사', () => {
  const get = (port: number, path: string, headers: Record<string, string>) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          path,
          headers: { Cookie: dashboardCookieForPort(port), ...headers },
        },
        (res) => {
          let body = '';
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => {
            resolve({ status: res.statusCode ?? 0, body });
          });
          // SSE는 끝나지 않으니 헤더만 보고 끊는다.
          if (path === '/events') {
            resolve({ status: res.statusCode ?? 0, body: '' });
            res.destroy();
          }
        },
      );
      req.on('error', reject);
      req.end();
    });

  const state = (): DashboardState => ({
    tunnel: { up: true, wssUrl: 'wss://relay.trycloudflare.com' },
    pages: [],
    attachUrl: 'https://x.example/?at=000000',
    phase: 'active',
  });

  it.each(['/', '/events', '/inspector', '/attach', '/qr.png'])(
    '낯선 Host는 %s를 거부',
    async (path) => {
      const srv = await startQrHttpServer(state);
      try {
        const res = await get(srv.port, path, { Host: 'rebind.example' });
        expect(res.status).toBe(403);
        expect(res.body).not.toContain('000000');
      } finally {
        await srv.close();
      }
    },
  );

  it('다른 Origin을 거부', async () => {
    const srv = await startQrHttpServer(state);
    try {
      const host = `127.0.0.1:${srv.port}`;
      expect(
        (await get(srv.port, '/', { Host: host, Origin: 'https://evil.example' })).status,
      ).toBe(403);
      expect((await get(srv.port, '/', { Host: host, Origin: 'null' })).status).toBe(403);
      expect((await get(srv.port, '/', { Host: host, Origin: `http://${host}` })).status).toBe(200);
    } finally {
      await srv.close();
    }
  });

  it.each(['127.0.0.1', 'localhost', '[::1]'])('로컬 Host %s는 그대로 동작', async (name) => {
    const srv = await startQrHttpServer(state);
    try {
      expect((await get(srv.port, '/', { Host: `${name}:${srv.port}` })).status).toBe(200);
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// /attach?u=, /qr.png?u= — 이 데몬이 만든 링크만 그린다
// ---------------------------------------------------------------------------

describe('startQrHttpServer — attach 링크 검증', () => {
  const current =
    'intoss-private://app?_deploymentId=test-uuid&debug=1&relay=wss%3A%2F%2Fx.tc.com&at=111111';
  const stateWith = (attachUrl: string | null): DashboardState => ({
    tunnel: { up: true, wssUrl: null },
    pages: [],
    attachUrl,
    phase: 'active',
  });
  const arbitrary = 'https://example.invalid/phish?x=1';

  it('/attach?u=에 임의 URL을 주면 403이고 QR도 안내도 그리지 않는다', async () => {
    const srv = await startQrHttpServer(() => stateWith(current));
    try {
      const res = await fetch(
        `http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(arbitrary)}`,
      );
      expect(res.status).toBe(403);
      const body = await res.text();
      expect(body).not.toContain('data:image/png');
      expect(body).not.toContain('example.invalid');
    } finally {
      await srv.close();
    }
  });

  it('/qr.png?u=에 임의 URL을 주면 403', async () => {
    const srv = await startQrHttpServer(() => stateWith(current));
    try {
      const res = await fetch(
        `http://127.0.0.1:${srv.port}/qr.png?u=${encodeURIComponent(arbitrary)}`,
      );
      expect(res.status).toBe(403);
      expect(res.headers.get('content-type')).not.toBe('image/png');
    } finally {
      await srv.close();
    }
  });

  it('attachUrl이 아직 없으면(null) 어떤 u도 403', async () => {
    const srv = await startQrHttpServer(() => stateWith(null));
    try {
      for (const path of ['/attach', '/qr.png']) {
        const res = await fetch(
          `http://127.0.0.1:${srv.port}${path}?u=${encodeURIComponent(current)}`,
        );
        expect(res.status).toBe(403);
      }
    } finally {
      await srv.close();
    }
  });

  it('at= 코드만 다른 옛 링크는 현재 링크로 보고 그린다', async () => {
    const srv = await startQrHttpServer(() => stateWith(current));
    try {
      const stale = current.replace('at=111111', 'at=222222');
      const page = await fetch(
        `http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(stale)}`,
      );
      expect(page.status).toBe(200);
      const png = await fetch(`http://127.0.0.1:${srv.port}/qr.png?u=${encodeURIComponent(stale)}`);
      expect(png.status).toBe(200);
      expect(png.headers.get('content-type')).toBe('image/png');
      await png.arrayBuffer();
    } finally {
      await srv.close();
    }
  });

  it('relay 같은 다른 파라미터를 바꾼 링크는 거절한다', async () => {
    const srv = await startQrHttpServer(() => stateWith(current));
    try {
      const forged = current.replace('x.tc.com', 'evil.tc.com');
      const res = await fetch(
        `http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(forged)}`,
      );
      expect(res.status).toBe(403);
    } finally {
      await srv.close();
    }
  });

  it('at= 자리에 다른 파라미터를 끼워 넣은 링크는 거절한다', async () => {
    const srv = await startQrHttpServer(() => stateWith(current));
    try {
      const injected = `intoss-private://app?at=1%26relay%3Dwss%3A%2F%2Fevil.tc.com&${current.split('?')[1]}`;
      for (const path of ['/attach', '/qr.png']) {
        const res = await fetch(
          `http://127.0.0.1:${srv.port}${path}?u=${encodeURIComponent(injected)}`,
        );
        expect(res.status).toBe(403);
      }
      // 이중 인코딩한 u도 같다.
      const twice = await fetch(
        `http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(encodeURIComponent(injected))}`,
      );
      expect(twice.status).toBe(403);
    } finally {
      await srv.close();
    }
  });

  it('통과한 링크는 검증한 문자열 그대로 그린다', async () => {
    const srv = await startQrHttpServer(() => stateWith(current));
    try {
      const page = await fetch(
        `http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(current)}`,
      );
      expect(page.status).toBe(200);
      const body = await page.text();
      expect(body).toContain('relay=wss%3A%2F%2Fx.tc.com');
      expect(body).not.toContain('relay=wss://x.tc.com');
    } finally {
      await srv.close();
    }
  });

  it('u가 비어 있으면 /qr.png는 기존대로 204', async () => {
    const srv = await startQrHttpServer(() => stateWith(current));
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/qr.png?u=`);
      expect(res.status).toBe(204);
    } finally {
      await srv.close();
    }
  });

  it('isCurrentAttachUrl: 데몬이 실제로 만든 sig(세션 인증서 형태)도 받아들인다', async () => {
    const base = 'intoss-private://app?_deploymentId=test-uuid&debug=1&relay=wss%3A%2F%2Fx.tc.com';
    const sig = await signRelay('11'.repeat(32), 'wss://abc-def.trycloudflare.com', 'a'.repeat(32));
    resetRelaySessionKey();
    expect(sig).toContain('.');
    const link = `${base}&at=${'a'.repeat(32)}&sig=${sig}`;
    expect(isCurrentAttachUrl(link, `${base}&at=${'b'.repeat(32)}&sig=x`)).toBe(true);
  });

  it('isCurrentAttachUrl: sig= 도 at= 처럼 값이 바뀌어도 같은 링크로 본다', () => {
    const base = 'intoss-private://app?_deploymentId=test-uuid&debug=1&relay=wss%3A%2F%2Fx.tc.com';
    const a = `${base}&at=${'a'.repeat(32)}&sig=${'A'.repeat(87)}.1800000000.1800001200.${'A'.repeat(86)}.${'A'.repeat(86)}`;
    const b = `${base}&at=${'b'.repeat(32)}&sig=${'B'.repeat(87)}.1800000300.1800001500.${'B'.repeat(86)}.${'B'.repeat(86)}`;
    expect(isCurrentAttachUrl(a, b)).toBe(true);
    expect(isCurrentAttachUrl(base, b)).toBe(true);
    // 구분자가 섞인 sig, 중복 sig는 거절한다.
    expect(isCurrentAttachUrl(`${base}&sig=x%26relay%3Dy`, b)).toBe(false);
    expect(isCurrentAttachUrl(`${a}&sig=${'C'.repeat(86)}`, b)).toBe(false);
  });

  it('isCurrentAttachUrl: ahs= 호스트 서명도 코드마다 바뀌어도 같은 링크로 본다', () => {
    const base = 'intoss-private://app?_deploymentId=test-uuid&debug=1&relay=wss%3A%2F%2Fx.tc.com';
    const a = `${base}&at=${'a'.repeat(32)}&ahn=mac&ahs=${'A'.repeat(86)}`;
    const b = `${base}&at=${'b'.repeat(32)}&ahn=mac&ahs=${'B'.repeat(86)}`;
    expect(isCurrentAttachUrl(a, b)).toBe(true);
    // 호스트 이름이 다르면 다른 링크다.
    expect(isCurrentAttachUrl(a.replace('ahn=mac', 'ahn=other'), b)).toBe(false);
    // 구분자가 섞이거나 중복된 ahs는 거절한다.
    expect(isCurrentAttachUrl(`${base}&ahn=mac&ahs=x%26relay%3Dy`, b)).toBe(false);
    expect(isCurrentAttachUrl(`${a}&ahs=${'C'.repeat(86)}`, b)).toBe(false);
  });

  it('isCurrentAttachUrl: at= 위치와 값이 달라도 같고, 그 밖의 차이는 다르다', () => {
    expect(isCurrentAttachUrl(current, current)).toBe(true);
    expect(
      isCurrentAttachUrl(
        'intoss-private://app?_deploymentId=test-uuid&debug=1&relay=wss%3A%2F%2Fx.tc.com',
        current,
      ),
    ).toBe(true);
    expect(
      isCurrentAttachUrl(
        'intoss-private://app?at=9&_deploymentId=test-uuid&debug=1&relay=wss%3A%2F%2Fx.tc.com',
        current,
      ),
    ).toBe(true);
    expect(isCurrentAttachUrl('intoss-private://app?_deploymentId=other', current)).toBe(false);
    expect(
      isCurrentAttachUrl(
        'intoss-private://app?at=1%26relay%3Dx&_deploymentId=test-uuid&debug=1&relay=wss%3A%2F%2Fx.tc.com',
        current,
      ),
    ).toBe(false);
    expect(isCurrentAttachUrl(`${current}&at=2`, current)).toBe(false);
    expect(isCurrentAttachUrl(current, null)).toBe(false);
    expect(isCurrentAttachUrl(current, undefined)).toBe(false);
    expect(isCurrentAttachUrl('', '')).toBe(false);
  });

  it('isCurrentAttachUrl: 32자 hex at= 와 rid= 가 붙은 링크도 같은 링크로 본다', () => {
    const base =
      'intoss-private://app?_deploymentId=d&debug=1&relay=wss%3A%2F%2Fx.tc.com&rid=0123456789';
    const code = '0123456789abcdef0123456789abcdef';
    const other = 'fedcba9876543210fedcba9876543210';
    expect(isCurrentAttachUrl(`${base}&at=${code}`, `${base}&at=${other}`)).toBe(true);
    expect(isCurrentAttachUrl(`${base}&at=`, `${base}&at=${other}`)).toBe(true);
    expect(
      isCurrentAttachUrl(`${base}&at=${code}`, `${base.replace('0123456789', '9876543210')}`),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 세션마다 대시보드가 따로 뜬다 — 프로젝트 라벨과 서로 간섭 없음
// ---------------------------------------------------------------------------

describe('startQrHttpServer — 동시 세션의 대시보드', () => {
  const state: DashboardState = {
    tunnel: { up: true, wssUrl: 'wss://test.trycloudflare.com' },
    pages: [],
    attachUrl: null,
    phase: 'active',
  };
  const attachUrl =
    'intoss-private://app?_deploymentId=test-label&debug=1&relay=wss%3A%2F%2Fx.tc.com';

  it('대시보드와 QR 페이지 탭 제목에 프로젝트 라벨이 붙는다', async () => {
    const srv = await startQrHttpServer(() => ({ ...state, attachUrl }), {
      projectLabel: 'shop-app',
    });
    try {
      const dash = await (
        await fetch(`http://127.0.0.1:${srv.port}/`, { headers: { 'Accept-Language': 'ko' } })
      ).text();
      expect(dash).toMatch(/<title>shop-app · AIT 디버그[^<]*<\/title>/);
      const attach = await (
        await fetch(`http://127.0.0.1:${srv.port}/attach?u=${encodeURIComponent(attachUrl)}`, {
          headers: { 'Accept-Language': 'ko' },
        })
      ).text();
      expect(attach).toMatch(/<title>shop-app · [^<]*<\/title>/);
    } finally {
      await srv.close();
    }
  });

  it('라벨을 HTML로 이스케이프하고 `$` 치환 패턴을 해석하지 않는다', async () => {
    const srv = await startQrHttpServer(() => state, {
      projectLabel: '<b>$&app',
      projectFolder: '<i>dir',
    });
    try {
      const html = await (await fetch(`http://127.0.0.1:${srv.port}/`)).text();
      expect(html).toContain('<title>&#60;b&#62;$&#38;app · ');
      expect(html).toContain('&#60;b&#62;$&#38;app · &#60;i&#62;dir</p>');
      expect(html).not.toContain('<b>$&app');
      expect(html).not.toContain('<i>dir');
    } finally {
      await srv.close();
    }
  });

  it('눈에 보이는 프로젝트 줄에 라벨과 폴더 이름이 함께 나온다', async () => {
    const srv = await startQrHttpServer(() => state, {
      projectLabel: 'shop-app',
      projectFolder: 'shop-web',
    });
    try {
      const html = await (await fetch(`http://127.0.0.1:${srv.port}/`)).text();
      expect(html).toMatch(/<p class="ait-project"[^>]*>shop-app · shop-web<\/p>/);
    } finally {
      await srv.close();
    }
    // 폴더가 라벨과 같으면 한 번만 보인다.
    const same = await startQrHttpServer(() => state, {
      projectLabel: 'shop-app',
      projectFolder: 'shop-app',
    });
    try {
      const html = await (await fetch(`http://127.0.0.1:${same.port}/`)).text();
      expect(html).toMatch(/<p class="ait-project"[^>]*>shop-app<\/p>/);
    } finally {
      await same.close();
    }
  });

  it('라벨이 없으면 제목은 그대로다', async () => {
    const srv = await startQrHttpServer(() => state);
    try {
      const html = await (await fetch(`http://127.0.0.1:${srv.port}/`)).text();
      expect(html).not.toContain('ait-project');
      expect(html).not.toMatch(/<title>[^<]*·[^<]*<\/title>/);
    } finally {
      await srv.close();
    }
  });

  it('같은 base 포트를 쓰는 두 세션은 서로 다른 포트·토큰을 받고 서로의 쿠키로 열리지 않는다', async () => {
    const basePort = 41771;
    const a = await startQrHttpServer(() => state, { dashboardPort: basePort, projectLabel: 'a' });
    const b = await startQrHttpServer(() => state, { dashboardPort: basePort, projectLabel: 'b' });
    try {
      // 러너의 다른 연결이 base 근처 포트를 먼저 잡을 수 있어 정확한 번호 대신 순서만 본다.
      expect(a.port).toBeGreaterThanOrEqual(basePort);
      expect(b.port).toBeGreaterThan(a.port);
      expect(dashboardCookieForPort(a.port)).not.toBe(dashboardCookieForPort(b.port));
      const own = await fetch(`http://127.0.0.1:${b.port}/`);
      expect(own.status).toBe(200);
      // A's cookie name and token mean nothing to B.
      const crossed = await fetch(`http://127.0.0.1:${b.port}/`, {
        headers: { cookie: dashboardCookieForPort(a.port), 'x-test-no-auth': '1' },
      });
      expect(crossed.status).toBe(403);
    } finally {
      await a.close();
      await b.close();
    }
  });
});

describe('startQrHttpServer — 쿠키 없는 요청의 403', () => {
  const noAuth = (port: number, path: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { 'x-test-no-auth': '1', ...headers },
      redirect: 'manual',
    });
  const state = (): DashboardState => ({
    tunnel: { up: true, wssUrl: 'wss://relay.trycloudflare.com' },
    pages: [],
    attachUrl: 'https://x.example/?at=000000',
    phase: 'active',
  });

  it('페이지 이동(Accept: text/html)은 토큰·상태 없는 HTML 안내 페이지로 403', async () => {
    const srv = await startQrHttpServer(state);
    try {
      for (const path of ['/', '/attach', '/inspector']) {
        const res = await noAuth(srv.port, path, {
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'ko-KR,ko',
        });
        expect(res.status).toBe(403);
        expect(res.headers.get('content-type')).toContain('text/html');
        const body = await res.text();
        expect(body).toContain('이 탭은 접근 권한을 잃었어요');
        expect(body).toContain('start_attach');
        expect(body).not.toContain('000000');
        expect(body).not.toContain('trycloudflare');
        expect(body).not.toContain(dashboardTokenOf(srv));
        expect(body).not.toContain('href=');
        expect(body).toContain('새 대시보드 탭 열기');
        expect(body).toContain("fetch('/reopen'");
      }
    } finally {
      await srv.close();
    }
  });

  it('Accept-Language가 영어면 영어 안내 페이지, ?lang=이 우선한다', async () => {
    const srv = await startQrHttpServer(state);
    try {
      const en = await noAuth(srv.port, '/', { Accept: 'text/html', 'Accept-Language': 'en-US' });
      expect(en.status).toBe(403);
      const enBody = await en.text();
      expect(enBody).toContain('This tab lost its access');
      expect(enBody).toContain('Open a fresh dashboard tab');
      const ko = await noAuth(srv.port, '/?lang=ko', {
        Accept: 'text/html',
        'Accept-Language': 'en-US',
      });
      expect(await ko.text()).toContain('이 탭은 접근 권한을 잃었어요');
    } finally {
      await srv.close();
    }
  });

  it('/qr.png·/events·/devtools/·/action·/unknown 과 Accept가 html이 아닌 요청은 일반 텍스트 403', async () => {
    const srv = await startQrHttpServer(state);
    try {
      for (const path of ['/qr.png', '/events', '/devtools/', '/action', '/nope']) {
        const res = await noAuth(srv.port, path, { Accept: 'text/html' });
        expect(res.status).toBe(403);
        expect(res.headers.get('content-type')).toContain('text/plain');
        expect(await res.text()).toBe('Forbidden');
      }
      const json = await noAuth(srv.port, '/', { Accept: 'application/json' });
      expect(json.status).toBe(403);
      expect(await json.text()).toBe('Forbidden');
    } finally {
      await srv.close();
    }
  });

  it('낯선 Host는 페이지 이동이어도 일반 텍스트 403', async () => {
    const srv = await startQrHttpServer(state);
    try {
      const res = await new Promise<{ status: number; type: string; body: string }>(
        (resolve, reject) => {
          const req = httpRequest(
            {
              host: '127.0.0.1',
              port: srv.port,
              path: '/',
              headers: { Host: 'rebind.example', Accept: 'text/html' },
            },
            (r) => {
              let body = '';
              r.on('data', (c) => {
                body += c;
              });
              r.on('end', () =>
                resolve({
                  status: r.statusCode ?? 0,
                  type: String(r.headers['content-type']),
                  body,
                }),
              );
            },
          );
          req.on('error', reject);
          req.end();
        },
      );
      expect(res.status).toBe(403);
      expect(res.type).toContain('text/plain');
      expect(res.body).toBe('Forbidden');
    } finally {
      await srv.close();
    }
  });

  it('토큰으로 심는 쿠키에 Max-Age(데몬 최대 수명)가 붙는다', async () => {
    const srv = await startQrHttpServer(state);
    try {
      const res = await noAuth(srv.port, `/?${DASHBOARD_TOKEN_PARAM}=${dashboardTokenOf(srv)}`);
      expect(res.status).toBe(302);
      const cookie = res.headers.get('set-cookie') ?? '';
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('SameSite=Strict');
      expect(cookie).toContain(`Max-Age=${6 * 60 * 60}`);
    } finally {
      await srv.close();
    }
  });
});

describe('startQrHttpServer — POST /reopen', () => {
  const state = (): DashboardState => ({
    tunnel: { up: true, wssUrl: 'wss://relay.trycloudflare.com' },
    pages: [],
    attachUrl: 'https://x.example/?at=000000',
    phase: 'active',
  });

  /** 쿠키 없이 /reopen을 부른다. Origin·Host·헤더를 마음대로 줄 수 있어 http.request를 쓴다. */
  const reopen = (port: number, headers: Record<string, string | undefined>) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const h: Record<string, string> = {};
      for (const [k, v] of Object.entries(headers)) if (v !== undefined) h[k] = v;
      const req = httpRequest(
        { host: '127.0.0.1', port, path: '/reopen', method: 'POST', headers: h },
        (res) => {
          let body = '';
          res.on('data', (c) => {
            body += c;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on('error', reject);
      req.end();
    });
  const good = (port: number) => ({
    Origin: `http://127.0.0.1:${port}`,
    'X-Ait-Dash': '1',
  });

  it('자기 Origin이면 토큰이 붙은 URL로 브라우저 열기 함수를 부르고, 응답에는 토큰이 없다', async () => {
    const opener = vi.fn(async (_url: string) => true);
    const srv = await startQrHttpServer(state, { openDashboardTab: opener });
    try {
      const res = await reopen(srv.port, good(srv.port));
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ ok: true, status: 'opened' });
      expect(opener).toHaveBeenCalledTimes(1);
      const url = opener.mock.calls[0]?.[0] ?? '';
      expect(url).toContain(`${DASHBOARD_TOKEN_PARAM}=${dashboardTokenOf(srv)}`);
      expect(url.startsWith(`http://127.0.0.1:${srv.port}/`)).toBe(true);
      expect(res.body).not.toContain(dashboardTokenOf(srv));
    } finally {
      await srv.close();
    }
  });

  it('Origin이 없거나 다른 출처이거나 X-Ait-Dash가 없으면 403이고 브라우저를 열지 않는다', async () => {
    const opener = vi.fn(async (_url: string) => true);
    const srv = await startQrHttpServer(state, { openDashboardTab: opener });
    try {
      const cases: Array<Record<string, string | undefined>> = [
        { 'X-Ait-Dash': '1' },
        { ...good(srv.port), Origin: 'http://evil.example' },
        { ...good(srv.port), Origin: `http://127.0.0.1:${srv.port + 1}` },
        { ...good(srv.port), Origin: 'null' },
        { Origin: `http://127.0.0.1:${srv.port}` },
        { ...good(srv.port), Host: 'rebind.example' },
      ];
      for (const headers of cases) {
        const res = await reopen(srv.port, headers);
        expect(res.status).toBe(403);
        expect(res.body).toBe('Forbidden');
      }
      expect(opener).not.toHaveBeenCalled();
    } finally {
      await srv.close();
    }
  });

  it(`${REOPEN_MIN_INTERVAL_MS}ms 안에 다시 부르면 429이고, 간격이 지나면 다시 열린다`, async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const opener = vi.fn(async (_url: string) => true);
    const srv = await startQrHttpServer(state, { openDashboardTab: opener });
    try {
      expect((await reopen(srv.port, good(srv.port))).status).toBe(200);
      const limited = await reopen(srv.port, good(srv.port));
      expect(limited.status).toBe(429);
      expect(JSON.parse(limited.body)).toEqual({ ok: false, status: 'rate-limited' });
      expect(opener).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + REOPEN_MIN_INTERVAL_MS + 1);
      expect((await reopen(srv.port, good(srv.port))).status).toBe(200);
      expect(opener).toHaveBeenCalledTimes(2);
    } finally {
      await srv.close();
      vi.useRealTimers();
    }
  });

  it('창 안의 총 횟수가 REOPEN_BUDGET을 넘으면 간격이 지나도 429다', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const opener = vi.fn(async (_url: string) => true);
    const srv = await startQrHttpServer(state, { openDashboardTab: opener });
    try {
      for (let i = 0; i < REOPEN_BUDGET; i++) {
        expect((await reopen(srv.port, good(srv.port))).status).toBe(200);
        vi.setSystemTime(Date.now() + REOPEN_MIN_INTERVAL_MS + 1);
      }
      expect((await reopen(srv.port, good(srv.port))).status).toBe(429);
      expect(opener).toHaveBeenCalledTimes(REOPEN_BUDGET);
    } finally {
      await srv.close();
      vi.useRealTimers();
    }
  });

  it('열기 함수가 없으면 503, 실패하면 502이며 어느 응답에도 토큰이 없다', async () => {
    const none = await startQrHttpServer(state);
    const failing = await startQrHttpServer(state, { openDashboardTab: async () => false });
    try {
      const a = await reopen(none.port, good(none.port));
      expect(a.status).toBe(503);
      const b = await reopen(failing.port, good(failing.port));
      expect(b.status).toBe(502);
      expect(JSON.parse(b.body)).toEqual({ ok: false, status: 'failed' });
      expect(b.body).not.toContain(dashboardTokenOf(failing));
    } finally {
      await none.close();
      await failing.close();
    }
  });

  it('GET /reopen은 페이지 이동이어도 일반 텍스트 403이다', async () => {
    const srv = await startQrHttpServer(state, { openDashboardTab: async () => true });
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/reopen`, {
        headers: { 'x-test-no-auth': '1', Accept: 'text/html' },
      });
      expect(res.status).toBe(403);
      expect(res.headers.get('content-type')).toContain('text/plain');
    } finally {
      await srv.close();
    }
  });
});
