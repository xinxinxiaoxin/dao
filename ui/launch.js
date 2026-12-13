(async () => {
  try {
    await window.magpie.ready;
    const service = magpie.service || `http://127.0.0.1:${(await magpie.options.get()).settingsPort || 38418}/`;
    const target = new URL(service, location.href);
    if (magpie.theme) target.hash = new URLSearchParams({ theme: JSON.stringify(magpie.theme) });
    location.replace(target.href);
  } catch (error) { document.getElementById('status').textContent = error.message; }
})();
