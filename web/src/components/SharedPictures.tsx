/** Settings, Account: the pictures this account shared by link, each opened, or taken down so its link shows nothing. */
import { createSignal, For, Show } from 'solid-js';
import { errorText, json } from '../lib/api';
import { tl, tlf } from '../lib/i18n';
import { formatDateTime } from '../lib/timezone';
import './snapshot-menu.css';

interface Shared {
  id: string;
  name: string;
  path: string;
  image: string;
  at: number;
}

export default function SharedPictures() {
  // A plain signal: a resource would hold the whole of Settings back until it came.
  const [list, setList] = createSignal<Shared[]>([]);
  const [error, setError] = createSignal<string | null>(null);
  json<{ snapshots: Shared[] }>('/api/snapshots').then((r) => setList(r.snapshots), () => {});
  const takeDown = async (s: Shared) => {
    if (!confirm(tlf('Take down {0}? Its link will show nothing.', s.name))) return;
    try {
      await json(`/api/snapshots/${s.id}`, { method: 'DELETE' });
      setList((l) => l.filter((x) => x.id !== s.id));
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  };
  return (
    <Show when={list().length}>
      <div class="set-shared">
        <b>{tl('Pictures shared by link')}</b>
        <p class="note">{tl('Anyone with a link sees its picture, for six months. The newest 200 are kept.')}</p>
        <Show when={error()}>{(e) => <span class="warn">▲ {e()}</span>}</Show>
        <div class="set-shared-list">
          <For each={list()}>
            {(s) => (
              <div class="set-shared-row">
                <a href={s.path} target="_blank" rel="noopener">
                  <img src={s.image} alt="" loading="lazy" width="64" height="36" />
                  <span class="who">
                    {s.name}
                    <span class="dim">{formatDateTime(s.at).slice(0, 16)}</span>
                  </span>
                </a>
                <button class="btn" onClick={() => void takeDown(s)}>
                  <span>{tl('Take down')}</span>
                </button>
              </div>
            )}
          </For>
        </div>
      </div>
    </Show>
  );
}
