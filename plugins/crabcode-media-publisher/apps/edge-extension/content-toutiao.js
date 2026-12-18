(function () {
  "use strict";

  function detectLoginOrVerificationWall() {
    const url = window.location.href;
    if (/\/auth\/|\/login|captcha|verify/iu.test(url)) {
      return "Toutiao page requires local login or human verification before filling.";
    }
    const captchaEl = document.querySelector("[class*='captcha'], [id*='captcha'], iframe[src*='verify']");
    if (captchaEl) {
      return "CAPTCHA or SMS verification dialog detected; complete locally before resuming.";
    }
    return null;
  }

  function findTitleInput() {
    return (
      document.querySelector("textarea[placeholder*='标题']") ||
      document.querySelector("input[placeholder*='标题']")
    );
  }

  function findEditorBody() {
    return (
      document.querySelector(".ProseMirror[contenteditable='true']") ||
      document.querySelector("[contenteditable='true']") ||
      document.querySelector("textarea[placeholder*='分享']")
    );
  }

  function setInputValue(el, value) {
    el.focus();
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      el.value = value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return el.value;
    }
    el.textContent = value;
    el.dispatchEvent(new InputEvent("input", { bubbles: true, data: value }));
    return el.textContent || "";
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== "CRABPUBLISH_PREPARE_TOUTIAO") return false;

    // 1. Strict origin verification before touching DOM
    if (window.location.origin !== "https://mp.toutiao.com") {
      sendResponse({
        status: "failed",
        readbackMatched: false,
        reasonCode: "ORIGIN_MISMATCH",
        message: `Unexpected origin: ${window.location.origin}`,
      });
      return false;
    }

    // 2. Detect login / CAPTCHA / SMS wall -> action_required (never bypass)
    const wallReason = detectLoginOrVerificationWall();
    if (wallReason) {
      sendResponse({
        status: "action_required",
        readbackMatched: false,
        reasonCode: "LOCAL_AUTH_OR_CAPTCHA_REQUIRED",
        message: wallReason,
      });
      return false;
    }

    const payload = msg.payload || {};
    const fields = payload.fields || {};
    const isMicroPost = payload.contentType === "toutiao.micro_post";
    const expectedTitle = String(fields.title || "").trim();
    const expectedBody = String(fields.bodyText || fields.bodyMarkdown || "").trim();

    // 3. Fill editor and verify readback (NEVER click final publish button automatically)
    const bodyEl = findEditorBody();
    if (!bodyEl) {
      sendResponse({
        status: "action_required",
        readbackMatched: false,
        reasonCode: "COMPOSER_NOT_READY",
        message: "Toutiao composer editor not found on the active tab; open the article/micro-post composer first.",
      });
      return false;
    }

    let titleMatched = true;
    if (!isMicroPost && expectedTitle) {
      const titleEl = findTitleInput();
      if (!titleEl) {
        sendResponse({
          status: "action_required",
          readbackMatched: false,
          reasonCode: "TITLE_INPUT_NOT_FOUND",
          message: "Toutiao article title input not found on current page.",
        });
        return false;
      }
      const actualTitle = setInputValue(titleEl, expectedTitle).trim();
      titleMatched = actualTitle === expectedTitle;
    }

    const actualBody = setInputValue(bodyEl, expectedBody).trim();
    const bodyMatched =
      expectedBody.length > 0 &&
      actualBody.includes(expectedBody.slice(0, Math.min(expectedBody.length, 48)));

    const readbackMatched = titleMatched && bodyMatched;
    sendResponse({
      status: readbackMatched ? "prepared_local" : "failed",
      readbackMatched,
      reasonCode: readbackMatched ? "LOCAL_FILL_READBACK_OK" : "READBACK_MISMATCH",
      message: readbackMatched
        ? "Filled Toutiao composer and verified title/body readback. Review and click publish locally."
        : "DOM readback did not match expected title/body; manual review required.",
      remoteRef: {
        remoteUrl: window.location.href,
      },
    });
    return false;
  });
})();
