// The page of a picture shared by link (bins/server snapshots): copying its
// address, and the picture as large as it was made, where it was pressed.
// Without this script the page still shows the picture and opens the terminal.
'use strict';
(() => {
  const copy = document.querySelector('.copy');
  const word = copy?.querySelector('span');
  let back = 0;
  copy?.addEventListener('click', async () => {
    // Its address alone, without what an app added to it on the way here.
    const link = location.origin + location.pathname;
    const said = await navigator.clipboard.writeText(link).then(() => true, () => false);
    if (!said) return void prompt('Copy this link', link);
    copy.classList.add('done');
    word.textContent = 'Copied';
    clearTimeout(back);
    back = setTimeout(() => {
      copy.classList.remove('done');
      word.textContent = 'Copy link';
    }, 2000);
  });

  const pic = document.querySelector('.pic');
  const img = pic?.querySelector('img');
  pic?.addEventListener('click', (e) => {
    const at = img.getBoundingClientRect();
    // Pressed by a key there is no point to it: the middle.
    const [x, y] = e.detail ? [(e.clientX - at.left) / at.width, (e.clientY - at.top) / at.height] : [0.5, 0.5];
    const full = document.body.classList.toggle('full');
    pic.setAttribute('aria-label', full ? 'Fit the picture to the window' : 'Show the picture full size');
    const box = pic.parentElement;
    if (full) box.scrollTo(img.offsetWidth * x - box.clientWidth / 2, img.offsetHeight * y - box.clientHeight / 2);
  });
})();
