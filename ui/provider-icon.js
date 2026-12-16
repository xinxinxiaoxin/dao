const element = id => document.getElementById(id);
const controls = element('controls');
const address = element('address');
const file = element('file');
const preview = element('preview');
const notice = element('notice');

function showError(error) {
  notice.className = 'error';
  notice.textContent = error.message;
}

function showAddress(open) {
  element('addressRow').hidden = !open;
  element('fetch').setAttribute('aria-expanded', String(open));
  if (open) address.focus();
}

function render(icon = '') {
  const remote = icon.startsWith('https://');
  address.value = remote ? icon : '';
  preview.hidden = remote;
  preview.src = icon.startsWith('data:image/') ? icon : 'icon.svg';
  preview.alt = icon ? '自定义图标' : '千刀';
  element('reset').hidden = !icon;
}

async function save(icon) {
  if (controls.disabled) return;
  controls.disabled = true;
  try {
    const options = await magpie.options.get();
    if (icon) options.providerIcon = icon;
    else delete options.providerIcon;
    await magpie.options.set(options);
    render(icon);
    showAddress(false);
    notice.className = '';
    notice.textContent = icon.startsWith('https://') ? '地址已保存，喜鹊会在后台获取图标。' : '供应商图标已保存。';
  } catch (error) { showError(error); }
  finally { controls.disabled = false; }
}

async function choosePicture() {
  const picture = file.files[0];
  if (!picture) return;
  file.value = '';
  try {
    if (picture.size > 750 * 1024) throw new Error('请选一张小于 750 KB 的图片。');
    const reader = new FileReader();
    const data = await new Promise((resolve, reject) => {
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(picture);
    });
    if (!data.startsWith('data:image/')) throw new Error('请选择图片文件。');
    const image = new Image();
    image.src = data;
    await image.decode().catch(() => { throw new Error('无法读取图片，请换一张图片。'); });
    await save(data);
  } catch (error) { showError(error); }
}

function useAddress() {
  const value = address.value.trim();
  let url;
  try { url = new URL(value); } catch {}
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash) {
    showError(new Error('请填写公开的 HTTPS 图片或网站首页地址。'));
    return;
  }
  if (url.pathname === '/' && !url.search) url.pathname = '/favicon.ico';
  return save(url.href);
}

async function init() {
  await magpie.ready;
  render((await magpie.options.get()).providerIcon);
  element('choose').onclick = () => file.click();
  file.onchange = choosePicture;
  element('fetch').onclick = () => showAddress(element('addressRow').hidden);
  element('reset').onclick = () => save('');
  element('use').onclick = useAddress;
  address.onkeydown = event => {
    if (event.key === 'Enter') useAddress();
    if (event.key === 'Escape') showAddress(false);
  };
  controls.disabled = false;
}

init().catch(showError);
