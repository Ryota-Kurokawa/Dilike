// Service Worker はクリップボードに触れないため、この見えないページで代わりに書き込む。
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id || msg?.type !== 'offscreen-copy') return;
  const box = document.getElementById('text');
  box.value = msg.text;
  box.select();
  reply(document.execCommand('copy'));
});
