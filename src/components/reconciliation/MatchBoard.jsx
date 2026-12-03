// components/reconciliation/MatchBoard.jsx
//
// What is left after the automatic matcher has done what it safely can, laid
// out so a person can finish the job: bank rows on the left, Tally vouchers on
// the right, click one of each and press Match - or drag one onto the other.
//
// The automatic matcher pairs rows with the same amount, direction and a close
// date, and stops there on purpose. What is left is a same-amount tie it
// refuses to guess at, or a pair whose amounts genuinely differ (a bank charge
// deducted, one transfer covering two vouchers, a part payment). No amount of
// cleverness with names fixes those; a person has to say "these go together".
import React, { useRef, useState } from 'react';
import { Search, GripVertical, X, Undo2 } from 'lucide-react';
import api from '../../services/api';

const rupees = (n) =>
  Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const sum = (rows) => rows.reduce((s, r) => s + Number(r.amount || 0), 0);
const fmtDate = (iso) =>
  iso
    ? new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' })
    : '—';
const byDate = (a, b) => (a.date || '').localeCompare(b.date || '') || a.amount - b.amount;

const MatchBoard = ({ result, accountNumber }) => {
  // Matching edits this copy in place, so the board stays instant; the server
  // has every match, and a fresh reconcile rebuilds this from it.
  const [data, setData] = useState(result);
  const [selBank, setSelBank] = useState(() => new Set());
  const [selBooks, setSelBooks] = useState(() => new Set());
  const [search, setSearch] = useState('');
  const [note, setNote] = useState('');
  const [overId, setOverId] = useState(null);
  const [toast, setToast] = useState(null);
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState(() => new Set());
  const drag = useRef(null);
  const toastTimer = useRef(null);

  const say = (text, isErr = false) => {
    setToast({ text, isErr });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 4200);
  };

  const bankRow = (key) => data.bankOnly.find((r) => r.key === key);
  const booksRow = (guid) => data.booksOnly.find((r) => r.guid === guid);
  const pickedBank = [...selBank].map(bankRow).filter(Boolean);
  const pickedBooks = [...selBooks].map(booksRow).filter(Boolean);

  // Received and Paid never belong together, so once anything is picked the
  // other direction is switched off rather than left to be matched by mistake.
  const direction = (pickedBank[0] || pickedBooks[0])?.direction || null;
  const bankTotal = sum(pickedBank);
  const booksTotal = sum(pickedBooks);

  // With rows picked on one side only, outline the rows on the other whose
  // amount would make the two sides agree - the likeliest partners.
  const wantBooks = pickedBank.length && !pickedBooks.length ? bankTotal : null;
  const wantBank = pickedBooks.length && !pickedBank.length ? booksTotal : null;
  const agrees = (a, b) => Math.abs(a - b) < 0.005;

  const q = search.trim().toLowerCase().replace(/,/g, '');
  const shown = (r) =>
    !q ||
    [r.party, r.narration, r.voucher, String(r.amount), rupees(r.amount).replace(/,/g, '')].some((v) =>
      String(v || '').toLowerCase().includes(q)
    );
  const bankRows = data.bankOnly.filter(shown).sort(byDate);
  const booksRows = data.booksOnly.filter(shown).sort(byDate);

  const flip = (set, setter, id) => {
    const next = new Set(set);
    next.has(id) ? next.delete(id) : next.add(id);
    setter(next);
  };

  const toggle = (side, id) => {
    const row = side === 'bank' ? bankRow(id) : booksRow(id);
    if (!row) return;
    const set = side === 'bank' ? selBank : selBooks;
    if (!set.has(id) && direction && row.direction !== direction) {
      return say("Received and Paid can't be matched together.", true);
    }
    flip(set, side === 'bank' ? setSelBank : setSelBooks, id);
  };

  // One path for every way of matching: the Match button, and a drop.
  const doMatch = async (bankKeys, bookGuids, why) => {
    const bank = bankKeys.map(bankRow).filter(Boolean);
    const books = bookGuids.map(booksRow).filter(Boolean);
    if (!bank.length || !books.length || busy) return;

    const bt = sum(bank);
    const kt = sum(books);
    if (
      Math.abs(bt - kt) > 0.005 &&
      !window.confirm(
        `These differ by ₹${rupees(Math.abs(bt - kt))}\n\nBank ₹${rupees(bt)}   ·   Tally ₹${rupees(kt)}\n\nMatch them anyway?`
      )
    ) {
      return;
    }

    setBusy(true);
    try {
      const saved = await api.createManualMatch(accountNumber, {
        bankKeys,
        bookGuids,
        bankTotal: bt,
        booksTotal: kt,
        note: why,
        // Who the person just said go together - this is what the matcher learns from.
        bankParties: [...new Set(bank.map((r) => r.party))],
        booksParties: [...new Set(books.map((r) => r.party))],
      });
      setData((d) => ({
        ...d,
        bankOnly: d.bankOnly.filter((r) => !bankKeys.includes(r.key)),
        booksOnly: d.booksOnly.filter((r) => !bookGuids.includes(r.guid)),
        manualMatched: [...d.manualMatched, { id: saved.id, note: why, createdAt: new Date().toISOString(), bank, books }],
      }));
      setSelBank(new Set());
      setSelBooks(new Set());
      setNote('');
      say(`Matched ₹${rupees(bt)}.`);
    } catch (e) {
      say(e.payload?.message || e.message, true);
    } finally {
      setBusy(false);
    }
  };

  const undo = async (id) => {
    if (busy) return;
    setBusy(true);
    try {
      await api.undoManualMatch(id);
      setData((d) => {
        const g = d.manualMatched.find((m) => m.id === id);
        if (!g) return d;
        // Both sides come back exactly as they were - the rows are all still here.
        return {
          ...d,
          bankOnly: [...d.bankOnly, ...g.bank.map((r) => ({ ...r, ambiguous: false }))],
          booksOnly: [...d.booksOnly, ...g.books],
          manualMatched: d.manualMatched.filter((m) => m.id !== id),
        };
      });
      say('Match undone.');
    } catch (e) {
      say(e.payload?.message || e.message, true);
    } finally {
      setBusy(false);
    }
  };

  const onDrop = (e, side, row, id) => {
    e.preventDefault();
    setOverId(null);
    const from = drag.current;
    drag.current = null;
    if (!from || from.side === side) return;
    const dragged = from.side === 'bank' ? bankRow(from.id) : booksRow(from.id);
    if (!dragged) return;
    if (dragged.direction !== row.direction) {
      return say("Received and Paid can't be matched together.", true);
    }
    const bankKey = side === 'bank' ? id : from.id;
    const bookGuid = side === 'bank' ? from.id : id;
    doMatch([bankKey], [bookGuid], '');
  };

  // A plain function that returns JSX, NOT a component. Declared as a component
  // inside this one it would be a new type on every render, so React would
  // unmount and remount every card whenever the drag-over highlight changed -
  // destroying the very element being dragged and cancelling the drag.
  const renderCard = ({ side, row, id, selected, suggested }) => {
    const dim = direction && row.direction !== direction;
    const incoming = row.direction === 'in';
    return (
      <div
        key={id}
        role="button"
        tabIndex={0}
        draggable
        onClick={() => toggle(side, id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggle(side, id);
          }
        }}
        onDragStart={(e) => {
          drag.current = { side, id };
          e.dataTransfer.setData('text/plain', id); // Firefox will not start a drag without data
          e.dataTransfer.effectAllowed = 'move';
        }}
        onDragEnd={() => {
          drag.current = null;
          setOverId(null);
        }}
        onDragOver={(e) => {
          if (drag.current && drag.current.side !== side) {
            e.preventDefault(); // this is what makes a card a valid drop target
            setOverId(id);
          }
        }}
        onDragLeave={() => setOverId((cur) => (cur === id ? null : cur))}
        onDrop={(e) => onDrop(e, side, row, id)}
        className={[
          'rounded-lg border-2 bg-white px-3 py-2 m-1.5 cursor-pointer select-none transition-colors',
          selected ? 'border-blue-600 bg-blue-50 ring-2 ring-blue-600' : 'border-gray-200 hover:border-gray-400',
          suggested && !selected ? 'border-green-600 ring-2 ring-green-200' : '',
          overId === id ? 'outline outline-2 outline-dashed outline-green-600' : '',
          dim ? 'opacity-30 cursor-not-allowed' : '',
        ].join(' ')}
      >
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-xs text-gray-500 flex items-center">
            <GripVertical className="w-3 h-3 mr-1 text-gray-300" />
            {fmtDate(row.date)}
            <span className={`ml-2 font-bold ${incoming ? 'text-green-700' : 'text-red-700'}`}>
              {incoming ? 'RECEIVED' : 'PAID'}
            </span>
          </span>
          <span className={`font-bold tabular-nums ${incoming ? 'text-green-700' : 'text-red-700'}`}>
            ₹{rupees(row.amount)}
          </span>
        </div>
        <div className="font-semibold text-gray-900 break-words">{row.party}</div>
        <div className="text-xs text-gray-500 break-words">
          {side === 'bank' ? row.narration : row.voucher}
        </div>
        {row.ambiguous && (
          <span className="inline-block mt-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-yellow-100 text-yellow-800">
            several equally likely
          </span>
        )}
      </div>
    );
  };

  // Proposals from what the matcher has learned. Only those whose rows are all
  // still unmatched are shown, so accepting or hand-matching one clears it.
  const sugId = (s) => `${s.bankKeys.join('|')}##${s.bookGuids.join('|')}`;
  const suggestions = (result.suggestions || []).filter(
    (s) => !dismissed.has(sugId(s)) && s.bankKeys.every(bankRow) && s.bookGuids.every(booksRow)
  );

  const nPicked = pickedBank.length + pickedBooks.length;
  const diff = bankTotal - booksTotal;

  const tiles = [
    { n: data.matched, label: 'matched automatically', good: true },
    { n: data.manualMatched.length, label: 'matched by hand', good: true },
    { n: data.bankOnly.length, label: 'in the bank, not found in Tally' },
    { n: data.booksOnly.length, label: 'in Tally, not found in the bank' },
  ];

  return (
    <div className="space-y-4">
      {toast && (
        <div
          className={`fixed top-4 right-4 z-50 max-w-sm px-4 py-3 rounded-lg shadow-lg text-white text-sm ${
            toast.isErr ? 'bg-red-600' : 'bg-blue-900'
          }`}
        >
          {toast.text}
        </div>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {tiles.map((t) => (
          <div key={t.label} className="bg-white rounded-lg shadow px-4 py-3">
            <div className={`text-2xl font-bold ${t.good ? 'text-green-700' : 'text-amber-600'}`}>{t.n}</div>
            <div className="text-xs text-gray-500">{t.label}</div>
          </div>
        ))}
      </div>

      {data.outsideStatement?.count > 0 && (
        <div className="bg-blue-50 border border-blue-200 text-blue-800 rounded-lg px-4 py-2.5 text-sm">
          {data.outsideStatement.count} Tally voucher{data.outsideStatement.count === 1 ? '' : 's'} dated outside the
          statement ({fmtDate(data.outsideStatement.from)} – {fmtDate(data.outsideStatement.to)}) weren&apos;t compared.
        </div>
      )}

      {suggestions.length > 0 && (
        <div className="bg-white rounded-lg shadow px-4 py-3 border-l-4 border-green-600">
          <h3 className="font-semibold text-gray-900">Suggested matches ({suggestions.length})</h3>
          <p className="text-xs text-gray-500 mb-2">
            Based on matches you made before. Nothing happens until you press Accept.
          </p>
          <div className="divide-y divide-gray-200 max-h-60 overflow-auto">
            {suggestions.map((s) => {
              const bank = s.bankKeys.map(bankRow);
              const books = s.bookGuids.map(booksRow);
              return (
                <div key={sugId(s)} className="flex items-center justify-between gap-4 py-2 text-sm">
                  <div className="min-w-0">
                    <b>₹{rupees(sum(bank))}</b> {bank.map((r) => r.party).join(', ')} ({fmtDate(bank[0].date)}) ↔{' '}
                    {books.map((r) => r.party).join(', ')} ({books.map((r) => fmtDate(r.date)).join(', ')})
                    <div className="text-xs text-gray-500">{s.reason}</div>
                  </div>
                  <div className="flex gap-2 flex-none">
                    <button
                      onClick={() => doMatch(s.bankKeys, s.bookGuids, 'Accepted suggestion')}
                      disabled={busy}
                      className="px-3 py-1 text-xs bg-green-600 text-white rounded-md hover:bg-green-700 disabled:opacity-50"
                    >
                      Accept
                    </button>
                    <button
                      onClick={() => setDismissed((d) => new Set(d).add(sugId(s)))}
                      className="px-3 py-1 text-xs border border-gray-300 rounded-md text-gray-700 hover:bg-gray-50"
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="bg-gray-100 rounded-lg px-4 py-2.5 text-sm text-gray-700">
        <b>Matching by hand:</b> click a row on each side, then press <b>Match</b> — or{' '}
        <b>drag a row from one side onto a row on the other</b>. Pick several rows on one side when one transfer covers
        two vouchers. Names don&apos;t need to look alike; amounts don&apos;t need to agree.
      </div>

      <div className="relative max-w-md">
        <Search className="w-4 h-4 absolute left-3 top-3 text-gray-400" />
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search a name or an amount…"
          className="w-full pl-9 pr-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
      </div>

      {/* Side by side, each scrolling on its own: dragging a row from one list
          onto a row in the other only works if both are on screen. */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
        {[
          { side: 'bank', title: 'Bank Statement', sub: 'Not found in Tally', hint: 'Money that moved with no voucher — or one you can pair up on the right.', rows: bankRows, total: data.bankOnly.length },
          { side: 'books', title: 'Tally Vouchers', sub: 'Not found in the bank statement', hint: 'Vouchers with no bank movement yet — or one you can pair up on the left.', rows: booksRows, total: data.booksOnly.length },
        ].map((col) => (
          <section key={col.side}>
            <h3 className="text-2xl font-extrabold text-blue-900 tracking-tight">
              {col.title}
              <span className="ml-3 text-base font-bold text-amber-600">{col.sub} · {col.total}</span>
            </h3>
            <p className="text-xs text-gray-500 mb-2">{col.hint}</p>
            <div className="max-h-[62vh] overflow-auto rounded-lg border border-gray-200 bg-gray-50 p-1 min-h-[80px]">
              {col.rows.length ? (
                col.rows.map((r) => {
                  const id = col.side === 'bank' ? r.key : r.guid;
                  const selected = (col.side === 'bank' ? selBank : selBooks).has(id);
                  const want = col.side === 'bank' ? wantBank : wantBooks;
                  return renderCard({
                    side: col.side,
                    row: r,
                    id,
                    selected,
                    suggested: want !== null && r.direction === direction && agrees(r.amount, want),
                  });
                })
              ) : (
                <div className="text-sm text-gray-500 p-4">
                  {col.total ? 'Nothing matches that search.' : 'Nothing left — all matched.'}
                </div>
              )}
            </div>
          </section>
        ))}
      </div>

      <details className="bg-white rounded-lg shadow px-4 py-3">
        <summary className="cursor-pointer font-semibold text-blue-900">
          Matched automatically ({(result.matchedPairs || []).length})
        </summary>
        <div className="mt-2 overflow-auto max-h-[60vh]">
          <table className="w-full text-sm table-fixed">
            <colgroup>
              <col className="w-[8%]" />
              <col className="w-[20%]" />
              <col className="w-[10%]" />
              <col className="w-[8%]" />
              <col className="w-[22%]" />
              <col className="w-[10%]" />
              <col className="w-[10%]" />
            </colgroup>
            <thead className="text-left text-xs text-gray-500 sticky top-0 bg-white">
              <tr>
                <th className="py-1 pr-3">Bank date</th>
                <th className="pr-3">Bank</th>
                <th className="pr-3 text-right">Bank amount</th>
                <th className="pr-3">Tally date</th>
                <th className="pr-3">Tally</th>
                <th className="pr-3 text-right">Tally amount</th>
                <th>Match</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 align-top">
              {(result.matchedPairs || []).map((p, i) => (
                <tr key={i}>
                  <td className="py-1.5 pr-3 whitespace-nowrap">{fmtDate(p.bank.date)}</td>
                  <td className="pr-3">
                    <div className="font-semibold">{p.bank.party}</div>
                    <div className="text-xs text-gray-500 break-words">{p.bank.narration}</div>
                  </td>
                  <td className={`pr-3 text-right tabular-nums font-semibold whitespace-nowrap ${p.bank.direction === 'in' ? 'text-green-700' : 'text-red-700'}`}>
                    {p.bank.direction === 'in' ? '+' : '−'}₹{rupees(p.bank.amount)}
                  </td>
                  <td className="pr-3 whitespace-nowrap">{fmtDate(p.books.date)}</td>
                  <td className="pr-3">
                    <div className="font-semibold">{p.books.party}</div>
                    <div className="text-xs text-gray-500">{p.books.voucher}</div>
                  </td>
                  <td className={`pr-3 text-right tabular-nums font-semibold whitespace-nowrap ${p.books.direction === 'in' ? 'text-green-700' : 'text-red-700'}`}>
                    {p.books.direction === 'in' ? '+' : '−'}₹{rupees(p.books.amount)}
                  </td>
                  <td className="text-xs">{p.confidence === 'high' ? 'name agrees' : 'amount & date only'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>

      <details className="bg-white rounded-lg shadow px-4 py-3">
        <summary className="cursor-pointer font-semibold text-blue-900">
          Matched by hand ({data.manualMatched.length})
        </summary>
        <div className="mt-2 divide-y divide-gray-200">
          {data.manualMatched.length ? (
            data.manualMatched.map((g) => {
              const bt = sum(g.bank);
              const kt = sum(g.books);
              return (
                <div key={g.id} className="flex items-center justify-between gap-4 py-2 text-sm">
                  <div className="min-w-0">
                    <b>₹{rupees(bt)}</b> in the bank ({g.bank.map((r) => r.party).join(', ') || 'not in this period'}) ↔{' '}
                    <b>₹{rupees(kt)}</b> in Tally ({g.books.map((r) => r.party).join(', ') || 'not in this period'})
                    {Math.abs(bt - kt) > 0.005 && (
                      <span className="ml-2 font-semibold text-amber-600">· differ by ₹{rupees(Math.abs(bt - kt))}</span>
                    )}
                    {g.note && <div className="text-xs text-gray-500">{g.note}</div>}
                  </div>
                  <button
                    onClick={() => undo(g.id)}
                    disabled={busy}
                    className="inline-flex items-center px-3 py-1 text-xs border border-gray-300 rounded-md text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                  >
                    <Undo2 className="w-3.5 h-3.5 mr-1" />
                    Undo
                  </button>
                </div>
              );
            })
          ) : (
            <div className="text-sm text-gray-500 py-2">Nothing matched by hand yet.</div>
          )}
        </div>
      </details>

      {/* Stays at the foot of the scrolling area, so it is always in reach
          however far down the list a row was picked. */}
      {nPicked > 0 && (
        <div className="sticky bottom-20 md:bottom-0 z-20 bg-white border-t-2 border-blue-900 shadow-[0_-4px_16px_rgba(0,0,0,0.12)] rounded-t-lg px-4 py-3 flex flex-wrap items-center gap-3">
          <div className="flex-1 min-w-[240px] text-sm">
            Bank: <b>{pickedBank.length} row{pickedBank.length === 1 ? '' : 's'} · ₹{rupees(bankTotal)}</b>
            {'  ·  '}
            Tally: <b>{pickedBooks.length} voucher{pickedBooks.length === 1 ? '' : 's'} · ₹{rupees(booksTotal)}</b>
            {pickedBank.length > 0 && pickedBooks.length > 0 ? (
              <span className={`ml-2 font-bold ${Math.abs(diff) < 0.005 ? 'text-green-700' : 'text-amber-600'}`}>
                {Math.abs(diff) < 0.005 ? 'amounts agree' : `differ by ₹${rupees(Math.abs(diff))}`}
              </span>
            ) : (
              <span className="ml-2 font-bold text-amber-600">
                now pick {pickedBank.length ? 'a Tally voucher' : 'a bank row'}
              </span>
            )}
          </div>
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={300}
            placeholder="Why? e.g. bank charge deducted (optional)"
            className="w-60 px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          <button
            onClick={() => doMatch([...selBank], [...selBooks], note.trim())}
            disabled={!pickedBank.length || !pickedBooks.length || busy}
            className="px-5 py-2 bg-blue-600 text-white font-semibold rounded-md hover:bg-blue-700 disabled:bg-gray-400"
          >
            Match
          </button>
          <button
            onClick={() => {
              setSelBank(new Set());
              setSelBooks(new Set());
            }}
            className="inline-flex items-center px-3 py-2 border border-gray-300 text-gray-700 rounded-md hover:bg-gray-50"
          >
            <X className="w-4 h-4 mr-1" />
            Clear
          </button>
        </div>
      )}
    </div>
  );
};

export default MatchBoard;
