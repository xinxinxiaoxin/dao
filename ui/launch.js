(async () => {
  try {
    await window.magpie.ready;
    const options = await magpie.options.get();
    const target = new URL(magpie.service || `http://127.0.0.1:${options.settingsPort || 38418}/`, location.href);
    if (magpie.theme) target.hash = new URLSearchParams({ theme: JSON.stringify(magpie.theme) });
    location.replace(target.href);
  } catch (error) { document.getElementById('status').textContent = error.message; }
})();
