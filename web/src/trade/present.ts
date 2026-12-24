/**
 * Which exchanges the order system offers this browser, and whether it has a
 * trading account to follow: read by panels and menus (the DOM, Settings,
 * Help) without loading the order system to find out. The client sets the
 * latter as accounts come and go.
 *
 * The order system is open to everyone, but not all its exchanges: Bitget to
 * every account, the others to the admin's alone for now, as the server says
 * in `/api/account` (`trader`), and those still being tried out to the admin
 * on tradoor's own site only (`trying`); a dev build signed out has them all. The last
 * answer is kept so the page shows it at once, then asked again. Hiding them
 * here is not what keeps anyone out: the server's routes for an exchange
 * refuse an account it is not open to.
 */
import { createSignal } from 'solid-js';
import { api } from '../lib/api';
import { session } from '../lib/owner';
import { readJson, writePref } from '../lib/prefs';

const ALL_KEY = 'tradingAll';
const TRYING_KEY = 'tradingTried';
const kept = (key: string) => (session() ? readJson(key) === true : import.meta.env.DEV);
const [everyExchange, setEveryExchange] = createSignal(kept(ALL_KEY));
const [trying, setTrying] = createSignal(kept(TRYING_KEY));
if (session()) {
  api.account().then(
    (s) => {
      setEveryExchange(s.trader === true);
      writePref(ALL_KEY, JSON.stringify(s.trader === true));
      setTrying(s.trying === true);
      writePref(TRYING_KEY, JSON.stringify(s.trying === true));
    },
    () => {},
  );
}
/** Every exchange offered to this account, not Bitget alone. */
export { everyExchange };
/** The exchanges still being tried out are offered too: to tradoor's own admin alone. */
export { trying };

// How many accounts the client last counted in this browser.
const [tradeOn, setTradeOn] = createSignal(Number(readJson('tradeAccounts')) > 0);
export { setTradeOn, tradeOn };
