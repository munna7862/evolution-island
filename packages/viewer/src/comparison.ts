import type { CheckpointFile } from '@evolution-island/shared';
import { tribeName } from './renderer/palette.js';
import type { FoundCheckpoint } from './run-loader.js';

export function comparisonRows(a: CheckpointFile, b: CheckpointFile) {
  const ids = new Set([...a.tribes, ...b.tribes].map((t) => t.tribeId));
  return [...ids]
    .sort((x, y) => x - y)
    .flatMap((id) => {
      const left = a.tribes.find((t) => t.tribeId === id);
      const right = b.tribes.find((t) => t.tribeId === id);
      const name = tribeName(id);
      const score = (t: typeof left) => t?.hallOfFame.find((h) => h.rank === 1)?.benchmarkScore;
      return [
        { label: name + ' · score', a: score(left), b: score(right) },
        { label: name + ' · next size', a: left?.size, b: right?.size },
      ];
    });
}

export function setupComparison(
  dialog: HTMLDialogElement,
  watch: (found: FoundCheckpoint) => void,
) {
  const a = dialog.querySelector<HTMLSelectElement>('#gen-a')!;
  const b = dialog.querySelector<HTMLSelectElement>('#gen-b')!;
  const watchA = dialog.querySelector<HTMLButtonElement>('#watch-a')!;
  const watchB = dialog.querySelector<HTMLButtonElement>('#watch-b')!;
  const table = dialog.querySelector('table')!;
  const note = dialog.querySelector<HTMLElement>('[role=status]')!;
  let choices: readonly FoundCheckpoint[] = [];
  const render = (): void => {
    const left = choices[a.selectedIndex]?.checkpoint;
    const right = choices[b.selectedIndex]?.checkpoint;
    table.replaceChildren();
    const unavailable = !left || !right || left.generation === right.generation;
    watchA.disabled = watchB.disabled = unavailable;
    table.hidden = unavailable;
    if (!left || !right || unavailable) {
      note.textContent =
        choices.length < 2
          ? 'Two compatible saved generations are needed.'
          : 'Choose different generations.';
      return;
    }
    note.textContent = 'Change = B − A. Scores rounded to two decimals. — means unavailable.';
    const header = table.createTHead().insertRow();
    for (const title of [
      'Tribe',
      'Gen ' + String(left.generation),
      'Gen ' + String(right.generation),
      'Change',
    ]) {
      const th = document.createElement('th');
      th.scope = 'col';
      th.textContent = title;
      header.append(th);
    }
    const body = table.createTBody();
    for (const row of comparisonRows(left, right)) {
      const tr = body.insertRow();
      const th = document.createElement('th');
      th.scope = 'row';
      th.textContent = row.label;
      tr.append(th);
      const diff = row.a === undefined || row.b === undefined ? undefined : row.b - row.a;
      for (const n of [row.a, row.b, diff])
        tr.insertCell().textContent =
          n === undefined || !Number.isFinite(n) ? '—' : String(Number(n.toFixed(2)));
    }
  };
  for (const select of [a, b]) select.addEventListener('change', render);
  for (const [button, select] of [
    [watchA, a],
    [watchB, b],
  ] as const) {
    button.addEventListener('click', () => {
      const found = choices[select.selectedIndex];
      if (found) {
        dialog.close();
        watch(found);
      }
    });
  }
  return (name: string, found: readonly FoundCheckpoint[], expected: number): void => {
    dialog.querySelector('h2')!.textContent = 'Compare · ' + name;
    dialog.querySelector('small')!.textContent =
      String(found.length) + ' of ' + String(expected) + ' published checkpoints available';
    if (choices !== found) {
      choices = found;
      for (const select of [a, b])
        select.replaceChildren(
          ...found.map(
            (f) =>
              new Option('Gen ' + String(f.checkpoint.generation), String(f.checkpoint.generation)),
          ),
        );
      b.selectedIndex = choices.length - 1;
    }
    render();
    dialog.showModal();
  };
}
