import { makePane, uid, type State } from './store';

/** First-run state: one workspace with one empty chat pane. */
export function seed(): State {
  const main = uid('w');
  const chat = makePane({ ws: main, title: 'New chat', createdAt: 0 });
  return {
    panes: { [chat.id]: chat },
    workspaces: [{ id: main, name: 'Main', folder: 'main', layout: { t: 'leaf', pane: chat.id }, focus: chat.id, max: null }],
    activeWs: main,
    palette: false,
    sidebar: true,
    archive: [],
  };
}
