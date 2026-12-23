// tradoor moved from tradoor.rsalianto.com to tradoorterminal.com: the old
// address, and www, send a visitor on to the same page here. Nothing of the
// browser's goes along, and nothing is taken from the address: an id read from a
// link would let whoever made the link choose it, and knowing a browser's id is
// what opens its drawings and layout.
//
// A plain script that nothing waits for: whenever it comes, the app has not
// started on the old address (main.tsx) and has not been held up on this one.
'use strict';
(() => {
  const HOME = 'tradoorterminal.com';
  if (['tradoor.rsalianto.com', `www.${HOME}`].includes(location.hostname)) location.replace(`https://${HOME}${location.pathname}${location.search}${location.hash}`);
})();
