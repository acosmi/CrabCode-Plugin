(function () {
  "use strict";
  const statusEl = document.getElementById("status");
  const hubInput = document.getElementById("hub-url");
  const codeInput = document.getElementById("pair-code");

  function setStatus(text) {
    statusEl.textContent = text;
  }

  chrome.runtime.sendMessage({ type: "GET_STATUS" }, (res) => {
    if (!res || !res.ok) {
      setStatus("无法读取扩展状态");
      return;
    }
    hubInput.value = res.hubBaseUrl || "https://acosmi.com/publish-hub";
    setStatus(res.paired ? `已配对设备：${res.deviceId}` : "尚未配对，请在 Hub 工作台生成配对码。");
  });

  document.getElementById("pair-form").addEventListener("submit", (e) => {
    e.preventDefault();
    setStatus("正在配对…");
    chrome.runtime.sendMessage(
      { type: "PAIR_DEVICE", pairingCode: codeInput.value, hubBaseUrl: hubInput.value },
      (res) => {
        if (!res || !res.ok) {
          setStatus(`配对失败：${res ? res.error : "未知错误"}`);
          return;
        }
        codeInput.value = "";
        setStatus(`配对成功：${res.deviceId}`);
      },
    );
  });

  document.getElementById("poll-btn").addEventListener("click", () => {
    setStatus("正在拉取任务…");
    chrome.runtime.sendMessage({ type: "POLL_NOW" }, (res) => {
      if (!res || !res.ok) {
        setStatus(`拉取失败：${res ? res.error : "未知错误"}`);
        return;
      }
      setStatus(res.polled ? `拉取完成，处理任务数：${res.jobs}` : "尚未配对设备");
    });
  });
})();
