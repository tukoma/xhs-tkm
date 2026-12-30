import {
  RISK_PAGE_PATTERNS,
  SELECTORS,
  DEFAULT_SITE_HOST,
  getSiteHost,
  hostMatchesSite,
  isKnownSiteHostname,
} from "./config.mjs";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function randRange(min, max) {
  return min + Math.random() * (max - min);
}

/**
 * Box-Muller truncated normal distribution clamped to [min, max].
 */
export function humanDelayMs(minMs, maxMs) {
  let u = 0;
  let v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  const z = Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  const mean = (minMs + maxMs) / 2;
  const std = (maxMs - minMs) / 4;
  const val = Math.round(mean + z * std);
  return Math.max(minMs, Math.min(maxMs, val));
}

export async function humanPause(minMs = 450, maxMs = 1200) {
  const ms = humanDelayMs(minMs, maxMs);
  await sleep(ms);
  return ms;
}

/**
 * Realistic reading dwell time based on content length (clamped to [2.4s, 11s]).
 */
export async function readingDwell(charCount = 120) {
  const baseMs = Math.min(8500, Math.max(2200, Math.round(charCount * 18)));
  const jitter = humanDelayMs(450, 2200);
  const total = Math.min(11000, baseMs + jitter);
  await sleep(total);
  return total;
}

function bezier2(p0, p1, p2, t) {
  const mt = 1 - t;
  return {
    x: mt * mt * p0.x + 2 * mt * t * p1.x + t * t * p2.x,
    y: mt * mt * p0.y + 2 * mt * t * p1.y + t * t * p2.y,
  };
}

async function moveBezierToSelector(page, selector) {
  const rect = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    el.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return { x: r.x, y: r.y, width: r.width, height: r.height, vw: window.innerWidth, vh: window.innerHeight };
  }, selector);

  if (!rect) return null;
  await humanPause(180, 380);

  const settled = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height, vw: window.innerWidth, vh: window.innerHeight };
  }, selector);

  const box = settled || rect;
  const targetX = Math.round(box.x + box.width * randRange(0.22, 0.78));
  const targetY = Math.round(box.y + box.height * randRange(0.22, 0.78));

  const startX = Math.max(20, Math.min(box.vw - 20, targetX + randRange(-220, 220)));
  const startY = Math.max(20, Math.min(box.vh - 20, targetY + randRange(-150, 150)));
  const ctrlX = (startX + targetX) / 2 + randRange(-75, 75);
  const ctrlY = (startY + targetY) / 2 + randRange(-55, 55);

  const steps = Math.floor(randRange(7, 13));
  for (let i = 1; i <= steps; i++) {
    const rawT = i / steps;
    const t = rawT < 0.5 ? 2 * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 2) / 2;
    const pt = bezier2({ x: startX, y: startY }, { x: ctrlX, y: ctrlY }, { x: targetX, y: targetY }, t);
    const jx = i === steps ? 0 : randRange(-1.5, 1.5);
    const jy = i === steps ? 0 : randRange(-1.5, 1.5);
    await page.mouse.move(Math.round(pt.x + jx), Math.round(pt.y + jy));
    await sleep(Math.round(randRange(10, 28)));
  }

  return { x: targetX, y: targetY };
}

export async function humanHover(page, selector, label = "hover element") {
  const pt = await moveBezierToSelector(page, selector);
  if (!pt) {
    await page.hover(selector);
    await humanPause(260, 560);
    return { method: "fallback_hover" };
  }
  await humanPause(220, 520);
  return { method: "bezier_hover", ...pt, label };
}

export async function humanMoveAndClick(page, selector, label = "click element") {
  const pt = await moveBezierToSelector(page, selector);
  if (!pt) {
    await page.click(selector);
    await humanPause(250, 620);
    return { method: "fallback_click" };
  }

  await humanPause(80, 210);
  await page.mouse.click(pt.x, pt.y, { label });
  await humanPause(260, 640);
  return { method: "bezier_click", ...pt };
}

export async function humanScroll(page, totalDeltaY = 800, { x = 620, y = 480, label = "scroll feed naturally" } = {}) {
  await page.mouse.move(Math.round(x + randRange(-40, 40)), Math.round(y + randRange(-40, 40)));
  let remaining = Math.abs(totalDeltaY);
  const sign = totalDeltaY >= 0 ? 1 : -1;

  while (remaining > 0) {
    const burst = Math.min(remaining, Math.round(randRange(200, 440)));
    await page.mouse.wheel(0, sign * burst, { label });
    remaining -= burst;
    await humanPause(300, 900);

    if (remaining > 200 && Math.random() < 0.16) {
      const back = Math.round(randRange(45, 105));
      await page.mouse.wheel(0, -sign * back, { label: "adjust scroll slightly" });
      await humanPause(240, 580);
    }
  }
}

export async function humanType(page, text) {
  const str = String(text || "");
  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (ch === "\n") {
      await page.keyboard.press("Shift+Enter");
      await humanPause(220, 500);
      i += 1;
      continue;
    }

    if (/^[\x20-\x7E]$/.test(ch)) {
      await page.keyboard.type(ch, { delay: humanDelayMs(50, 125) });
      if (/[,.!?;:]/.test(ch)) {
        await humanPause(150, 380);
      }
      i += 1;
      continue;
    }

    const chunkLen = Math.floor(randRange(1, 5));
    let chunk = "";
    while (chunk.length < chunkLen && i + chunk.length < str.length) {
      const next = str[i + chunk.length];
      if (next === "\n" || /^[\x20-\x7E]$/.test(next)) break;
      chunk += next;
      if (/[，。！？、；：]/.test(next)) break;
    }
    if (!chunk) chunk = ch;

    await sleep(humanDelayMs(90 * chunk.length, 210 * chunk.length));
    await page.keyboard.insertText(chunk);

    if (/[，。！？、；：]$/.test(chunk)) {
      await humanPause(220, 580);
    } else {
      await humanPause(75, 220);
    }
    i += chunk.length;
  }
}

export async function readToastMessages(page) {
  return await page.evaluate((sel) => {
    const els = [...document.querySelectorAll(sel.toastElement)];
    const msgs = [];
    const seen = new Set();
    for (const el of els) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const t = (el.innerText || "").trim().replace(/\s+/g, " ");
      if (t && !seen.has(t)) {
        seen.add(t);
        msgs.push(t);
      }
    }
    return msgs;
  }, SELECTORS);
}

const TOAST_SUCCESS_RE = /(成功|已保存|已更新|已提交|已删除|已修改|已存入草稿|已存草稿|保存完成|操作完成|已发布|已发送|审核通过)/;
const TOAST_HARD_FAIL_RE = /(失败|异常|错误|违规|超时|拒绝|封禁|受限|无法|不能|未通过|不支持)/;
const TOAST_ERROR_RE = /(失败|异常|错误|频繁|繁忙|开小差|请稍候|请稍后|稍后再试|稍后重试|稍后操作|重试|修改后重试|验证码|安全验证|上限|违规|不符合|社区规范|不可|无法|超时|不能|无权|未通过|不支持|请先|已达|已满|拒绝|封禁|受限|过长|不存在|失效|太快|请修改|暂无权限)/;

/**
 * Pure toast classifier: error-like platform copy fails the submit; explicit success
 * copy (e.g. "已保存成功，今日上限 1/5") never trips it even when it mentions quota or
 * "稍后". Unknown copy defaults to not-error (only recognized failure wording fails).
 */
export function isErrorToastText(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  if (TOAST_SUCCESS_RE.test(s) && !TOAST_HARD_FAIL_RE.test(s)) return false;
  return TOAST_ERROR_RE.test(s);
}

export function findErrorToast(toasts = []) {
  for (const t of toasts || []) {
    if (isErrorToastText(t)) return String(t).trim();
  }
  return null;
}

const LOGIN_ONLY_RISK_PATTERNS = new Set(["请先登录", "登录后查看更多"]);

/**
 * Pure path-based classification of risk-control signals collected from a live page.
 *
 * Redirects are classified by parsed URL.pathname only, so query parameters such as
 * `?redirectPath=/website-login/captcha` on a login URL never trigger a false captcha:
 *   - `/website-login/captcha` (and `/captcha*`)      -> risk control (captcha)
 *   - `/website-login` or `/website-login/*` (other)  -> login required (NOT risk control)
 *   - `creator.<site>/login`                          -> login required
 */
export function classifyRiskControl({
  url = "",
  title = "",
  bodyText = "",
  toastText = "",
  modalText = "",
  captchaEl = false,
  loginModalEl = false,
  patterns = RISK_PAGE_PATTERNS,
  siteHost = DEFAULT_SITE_HOST,
} = {}) {
  let parsed = null;
  try {
    parsed = new URL(String(url || ""));
  } catch {
    parsed = null;
  }
  const rawPath = parsed?.pathname || "";
  const pathname = (rawPath || "/").replace(/\/+$/, "") || "/";
  const pathLower = pathname.toLowerCase();
  const host = (parsed?.hostname || "").toLowerCase();
  const params = parsed?.searchParams || null;
  const body = String(bodyText || "");

  const isNotFound404 =
    /(?:^|\/)404(?:\/|$)/.test(pathLower) ||
    (params ? params.get("error_code") === "300031" : false) ||
    String(title || "").includes("你访问的页面不见了") ||
    (body.length < 600 && /当前笔记暂时无法浏览|你访问的页面不见了|笔记已被删除/.test(body));

  if (isNotFound404) {
    return {
      riskDetected: false,
      isNotFound404: true,
      loginModal: false,
      captchaEl: false,
      isCaptchaUrl: false,
      isLoginUrl: false,
      matchedTexts: [],
      toastText: String(toastText || ""),
      url: String(url || ""),
      title: String(title || ""),
      pathname,
    };
  }

  const isWebsiteLoginCaptcha =
    pathLower === "/website-login/captcha" || pathLower.startsWith("/website-login/captcha/");
  const isCaptchaPath = isWebsiteLoginCaptcha || pathLower === "/captcha" || pathLower.startsWith("/captcha/");
  const verifyParam = Boolean(params && (String(params.get("verifyType") || "").trim() || String(params.get("verifyMsg") || "").trim()));
  const isCaptchaUrl = isCaptchaPath || verifyParam;

  const isWebsiteLoginPath = pathLower === "/website-login" || pathLower.startsWith("/website-login/");
  const isCreatorLogin =
    (hostMatchesSite(host, siteHost || DEFAULT_SITE_HOST) || isKnownSiteHostname(host)) &&
    host.startsWith("creator.") &&
    (pathLower === "/login" || pathLower.startsWith("/login/"));
  const isLoginUrl = !isCaptchaUrl && (isWebsiteLoginPath || isCreatorLogin);
  const loginModal = isLoginUrl || Boolean(loginModalEl);

  const visibleCaptchaEl = Boolean(captchaEl);
  const shortInterstitial = body.length < 350 ? body : "";
  const signalSurface = `${toastText || ""} ${modalText || ""} ${shortInterstitial}`;
  const matchedTexts = (patterns || []).filter(
    (p) => signalSurface.includes(p) && !(isLoginUrl && LOGIN_ONLY_RISK_PATTERNS.has(p))
  );
  const riskDetected = visibleCaptchaEl || isCaptchaUrl || matchedTexts.length > 0;

  return {
    riskDetected,
    isNotFound404: false,
    loginModal,
    captchaEl: visibleCaptchaEl,
    isCaptchaUrl,
    isLoginUrl,
    matchedTexts,
    toastText: String(toastText || ""),
    url: String(url || ""),
    title: String(title || ""),
    pathname,
  };
}

/**
 * Inspect live page for 404 (benign), login modal, or real risk/CAPTCHA signals.
 * DOM signals are gathered in the page, then classified host-side by classifyRiskControl.
 */
export async function detectRiskControl(page) {
  const signals = await page.evaluate(({ sel }) => {
    const url = location.href;
    const title = document.title || "";
    const bodyText = (document.body?.innerText || "").trim();
    const captchaEl = !![...document.querySelectorAll(sel.captchaElement)].find((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 40 && r.height > 40;
    });
    const loginModalEl = !!document.querySelector(sel.loginModal);
    const toastText = [...document.querySelectorAll(sel.toastElement)]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })
      .map((el) => (el.innerText || "").trim())
      .filter(Boolean)
      .join(" | ");
    const modalText = [...document.querySelectorAll(sel.dialogElement)]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 80 && r.height > 40;
      })
      .map((el) => (el.innerText || "").trim())
      .filter(Boolean)
      .join(" | ");
    // `isNotFound404` stays false here: 404 classification is path-based host-side below.
    return { url, title, bodyText, toastText, modalText, captchaEl, loginModalEl, isNotFound404: false };
  }, { sel: SELECTORS });

  const sig = signals && typeof signals === "object" ? signals : {};
  const legacyModalText =
    sig.modalText !== undefined ? sig.modalText : Array.isArray(sig.matchedTexts) ? sig.matchedTexts.join(" | ") : "";
  const legacyRisk = sig.riskDetected === true || sig.isCaptchaUrl === true;
  const result = classifyRiskControl({
    url: sig.url,
    title: sig.title,
    bodyText: sig.bodyText,
    toastText: sig.toastText,
    modalText: legacyModalText,
    captchaEl: Boolean(sig.captchaEl) || legacyRisk,
    loginModalEl: Boolean(sig.loginModalEl ?? sig.loginModal),
    patterns: RISK_PAGE_PATTERNS,
    siteHost: getSiteHost(),
  });
  // Tolerate pre-classified 404 signal objects from older page adapters/mocks.
  if (!result.isNotFound404 && sig.isNotFound404 === true) {
    return {
      ...result,
      isNotFound404: true,
      riskDetected: false,
      loginModal: false,
      captchaEl: false,
      isCaptchaUrl: false,
      isLoginUrl: false,
      matchedTexts: [],
    };
  }
  return result;
}

/**
 * Reusable hit-checked click: verify viewport visibility, the full ancestor opacity chain
 * (product >= minOpacity, default 0.1) and an elementFromPoint hit-test before moving the
 * pointer and clicking. Never clicks when any check fails; callers receive a structured
 * verdict (`clicked: false`, code/reason) instead of a blind click.
 */
export async function clickElementChecked(page, selector, { label = "click element", minOpacity = 0.1 } = {}) {
  const verdict = await page.evaluate(
    ({ sel, minOpacity: minOp }) => {
      const el = document.querySelector(sel);
      if (!el) return { ok: false, code: "ELEMENT_NOT_FOUND", reason: `未找到元素: ${sel}` };
      const firstRect = el.getBoundingClientRect();
      if (!(firstRect.width > 0 && firstRect.height > 0)) {
        return { ok: false, code: "ELEMENT_NOT_VISIBLE", reason: "元素尺寸为 0（不可见）" };
      }
      try {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      } catch {
        try {
          el.scrollIntoView({ block: "center", inline: "center" });
        } catch {
          // ignore scroll failures and verify current position
        }
      }
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) {
        return { ok: false, code: "ELEMENT_NOT_VISIBLE", reason: "滚动后元素尺寸为 0（不可见）" };
      }
      const vw = Number(window.innerWidth) || 0;
      const vh = Number(window.innerHeight) || 0;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;

      // Ancestor opacity chain + visibility/display computed styles.
      let effectiveOpacity = 1;
      let node = el;
      while (node) {
        const cs = typeof getComputedStyle === "function" ? getComputedStyle(node) : null;
        if (cs) {
          if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") {
            return { ok: false, code: "ELEMENT_NOT_VISIBLE", reason: "元素或其祖先被 display/visibility 隐藏" };
          }
          const op = parseFloat(cs.opacity);
          if (Number.isFinite(op)) effectiveOpacity *= op;
          if (effectiveOpacity < minOp) {
            return {
              ok: false,
              code: "ELEMENT_TRANSPARENT",
              opacity: Number(effectiveOpacity.toFixed(4)),
              reason: `元素祖先链有效透明度 ${effectiveOpacity.toFixed(3)} 低于阈值 ${minOp}`,
            };
          }
        }
        node = node.parentElement || null;
      }

      if (!(cx >= 0 && cy >= 0 && cx <= vw && cy <= vh)) {
        return {
          ok: false,
          code: "ELEMENT_OUT_OF_VIEWPORT",
          point: { x: Math.round(cx), y: Math.round(cy) },
          viewport: { width: vw, height: vh },
          reason: "元素中心点不在当前视口内",
        };
      }

      const hit = typeof document.elementFromPoint === "function" ? document.elementFromPoint(cx, cy) : null;
      if (!hit) {
        return { ok: false, code: "ELEMENT_OCCLUDED", reason: "elementFromPoint 未返回目标或任何元素" };
      }
      const hitOk = hit === el || (typeof el.contains === "function" && el.contains(hit));
      if (!hitOk) {
        return {
          ok: false,
          code: "ELEMENT_OCCLUDED",
          hit: String(hit.tagName || hit.className || "unknown"),
          reason: "点击坐标被其他元素遮挡（elementFromPoint 未命中目标）",
        };
      }

      return {
        ok: true,
        x: Math.round(cx),
        y: Math.round(cy),
        opacity: Number(effectiveOpacity.toFixed(4)),
        width: r.width,
        height: r.height,
        viewport: { width: vw, height: vh },
      };
    },
    { sel: selector, minOpacity }
  );

  if (!verdict || verdict.ok !== true) {
    const code = verdict?.code || "ELEMENT_NOT_CLICKABLE";
    return {
      clicked: false,
      code,
      reason: verdict?.reason || "点击前校验失败",
      details: verdict || null,
      selector,
      label,
    };
  }

  await humanPause(80, 210);
  await page.mouse.move(verdict.x, verdict.y);
  await humanPause(40, 120);
  await page.mouse.click(verdict.x, verdict.y, { label });
  await humanPause(260, 640);
  return {
    clicked: true,
    method: "checked_click",
    x: verdict.x,
    y: verdict.y,
    opacity: verdict.opacity,
    selector,
    label,
  };
}
