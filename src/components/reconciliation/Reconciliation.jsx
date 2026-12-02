// components/reconciliation/Reconciliation.jsx
//
// Bank reconciliation, from the admin panel.
//
// The backend cannot reach Tally - only the till can - so this page never asks
// Tally anything. "Refresh from Tally" asks the till to read the bank ledger
// and upload a snapshot; reconciling then happens entirely on the server
// against that snapshot. That means the till only has to be on for the
// refresh, not for every look at the results - and it means the page owes the
// reader one thing in return: how old the Tally data is.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Upload, RefreshCw, Landmark, AlertTriangle } from 'lucide-react';
import api from '../../services/api';
import MatchBoard from './MatchBoard';

const POLL_MS = 3000;
const GIVE_UP_MS = 90000; // the till polls every 10s; this is generous

const isoDay = (v) => String(v || '').slice(0, 10);
const fmtDay = (iso) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });

function age(at) {
  if (!at) return null;
  const mins = Math.max(0, Math.round((Date.now() - new Date(at).getTime()) / 60000));
  const when = new Date(at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  const ago = mins < 2 ? 'just now' : mins < 90 ? `${mins} min ago` : mins < 2880 ? `${Math.round(mins / 60)} h ago` : `${Math.round(mins / 1440)} days ago`;
  // A voucher entered after the snapshot is not in it, so a day-old snapshot is
  // worth saying out loud, not just showing.
  return { text: `${when} (${ago})`, stale: mins > 24 * 60 };
}

const Reconciliation = () => {
  const [statements, setStatements] = useState([]);
  const [account, setAccount] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [books, setBooks] = useState(null); // { syncedAt, transactionCount }
  const [result, setResult] = useState(null);
  const [resultKey, setResultKey] = useState(0); // remounts the board on a fresh reconcile
  const [loading, setLoading] = useState(true);
  const [phase, setPhase] = useState('idle'); // idle | uploading | waiting | reconciling
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const poll = useRef(null);

  useEffect(() => () => clearInterval(poll.current), []);

  // Reloaded when a fresh result arrives, since matching by hand teaches it.
  const [aliases, setAliases] = useState([]);
  useEffect(() => {
    if (!account) return;
    api.getAliases(account).then(setAliases).catch(() => setAliases([]));
  }, [account, resultKey]);

  const forget = async (id) => {
    try {
      await api.deleteAlias(id);
      setAliases((l) => l.filter((a) => a.id !== id));
    } catch (e) {
      setError(e.payload?.message || e.message);
    }
  };

  const pick = (s) => {
    setAccount(s.accountNumber);
    setFrom(isoDay(s.periodFrom));
    setTo(isoDay(s.periodTo));
  };

  const loadStatements = useCallback(async (select) => {
    try {
      const list = await api.getReconStatements();
      setStatements(list);
      const target = (select && list.find((s) => s.accountNumber === select.accountNumber && isoDay(s.periodFrom) === isoDay(select.periodFrom) && isoDay(s.periodTo) === isoDay(select.periodTo))) || list[0];
      if (target) pick(target);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadStatements();
  }, [loadStatements]);

  const reconcile = useCallback(async () => {
    setPhase('reconciling');
    setError('');
    try {
      const out = await api.getReconResult(account, from, to);
      setResult(out);
      setResultKey((k) => k + 1);
      setBooks((b) => ({ ...(b || {}), syncedAt: out.booksSyncedAt }));
    } catch (e) {
      setResult(null);
      // 409 here means "no snapshot yet" - an instruction, not a failure.
      if (e.status === 409) setInfo(e.payload?.message || 'Refresh from Tally first.');
      else setError(e.payload?.message || e.message);
    } finally {
      setPhase('idle');
    }
  }, [account, from, to]);

  // Whenever the account or dates change, see whether Tally has been read for
  // them already - and if so, show the result straight away.
  useEffect(() => {
    if (!account || !from || !to) return;
    let cancelled = false;
    setResult(null);
    setInfo('');
    setError('');
    (async () => {
      try {
        const s = await api.getBooksStatus(account, from, to);
        if (cancelled) return;
        setBooks(s);
        if (s.syncedAt) reconcile();
        else setInfo('Tally has not been read for these dates yet. Press "Refresh from Tally".');
      } catch (e) {
        if (!cancelled) setError(e.message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [account, from, to, reconcile]);

  const upload = async (file) => {
    if (!file) return;
    setPhase('uploading');
    setError('');
    setInfo('');
    try {
      const base64 = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result).split(',')[1]);
        r.onerror = reject;
        r.readAsDataURL(file);
      });
      const done = await api.uploadBankStatement(base64);
      setInfo(`Uploaded ${done.transactionCount} transactions, ${fmtDay(isoDay(done.periodFrom))} to ${fmtDay(isoDay(done.periodTo))}.`);
      await loadStatements({ accountNumber: done.accountNumber, periodFrom: done.periodFrom, periodTo: done.periodTo });
    } catch (e) {
      setError(e.payload?.message || e.message);
    } finally {
      setPhase('idle');
    }
  };

  // Ask the till to read Tally, then wait for it. The till answers within ten
  // seconds if it is on, and says so if Tally is shut; if it does not answer at
  // all the page says THAT, rather than leaving a spinner turning for ever.
  const refresh = async () => {
    setPhase('waiting');
    setError('');
    setInfo('');
    try {
      await api.requestBooksSync(account, from, to);
      const started = Date.now();
      clearInterval(poll.current);
      poll.current = setInterval(async () => {
        try {
          const s = await api.getBooksStatus(account, from, to);
          const status = s.request?.status;
          if (status === 'done') {
            clearInterval(poll.current);
            setBooks(s);
            await reconcile();
          } else if (status === 'failed') {
            clearInterval(poll.current);
            setPhase('idle');
            setError(s.request.error || 'The till could not read Tally.');
          } else if (Date.now() - started > GIVE_UP_MS) {
            clearInterval(poll.current);
            setPhase('idle');
            setError('The till did not answer. Is that computer switched on, and is the companion running?');
          }
        } catch (e) {
          clearInterval(poll.current);
          setPhase('idle');
          setError(e.message);
        }
      }, POLL_MS);
    } catch (e) {
      setPhase('idle');
      setError(e.payload?.message || e.message);
    }
  };

  const fresh = age(books?.syncedAt);
  const busy = phase !== 'idle';
  const ready = account && from && to && to >= from;

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-2xl font-bold text-gray-900">Bank Reconciliation</h2>
        <p className="text-sm text-gray-500 mt-1">
          Match the bank statement against the bank ledger in Tally.
        </p>
      </div>

      {error && (
        <div className="bg-red-50 border border-red-200 text-red-700 rounded-md px-4 py-3 text-sm">{error}</div>
      )}
      {info && !error && (
        <div className="bg-blue-50 border border-blue-200 text-blue-800 rounded-md px-4 py-3 text-sm">{info}</div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* 1. the statement */}
        <div className="bg-white rounded-lg shadow p-5">
          <h3 className="font-semibold text-gray-900 flex items-center">
            <Landmark className="w-4 h-4 mr-2 text-blue-600" />
            1. Bank statement
          </h3>
          <p className="text-sm text-gray-500 mt-1 mb-3">
            The .xls downloaded from SBI net banking. Uploading the same period again replaces the earlier copy.
          </p>
          <label className="inline-flex items-center px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 cursor-pointer">
            <Upload className="w-4 h-4 mr-2" />
            {phase === 'uploading' ? 'Uploading…' : 'Upload a statement'}
            <input type="file" hidden disabled={busy} onChange={(e) => { upload(e.target.files[0]); e.target.value = ''; }} />
          </label>

          {statements.length > 0 && (
            <div className="mt-4">
              <label className="block text-xs font-semibold text-gray-500 mb-1">Uploaded statements</label>
              <select
                value={`${account}|${from}|${to}`}
                onChange={(e) => {
                  const [a, f, t] = e.target.value.split('|');
                  const s = statements.find((x) => x.accountNumber === a && isoDay(x.periodFrom) === f && isoDay(x.periodTo) === t);
                  if (s) pick(s);
                }}
                className="w-full px-3 py-2 border border-gray-300 rounded-md bg-white"
              >
                {statements.map((s) => (
                  <option key={s.id} value={`${s.accountNumber}|${isoDay(s.periodFrom)}|${isoDay(s.periodTo)}`}>
                    {s.accountNumber} · {fmtDay(isoDay(s.periodFrom))} – {fmtDay(isoDay(s.periodTo))} · {s.transactionCount} transactions
                  </option>
                ))}
              </select>
            </div>
          )}
          {!loading && statements.length === 0 && (
            <p className="mt-3 text-sm text-gray-500">No statement uploaded yet.</p>
          )}
        </div>

        {/* 2. Tally */}
        <div className="bg-white rounded-lg shadow p-5">
          <h3 className="font-semibold text-gray-900 flex items-center">
            <RefreshCw className="w-4 h-4 mr-2 text-blue-600" />
            2. Tally
          </h3>
          <p className="text-sm text-gray-500 mt-1 mb-3">
            Reads this company&apos;s Receipt, Payment and Contra vouchers on the bank ledger. Needs the till switched on, and only for this step.
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label className="block text-xs font-semibold text-gray-500 mb-1">From</label>
              <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="px-3 py-2 border border-gray-300 rounded-md" />
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-500 mb-1">To</label>
              <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="px-3 py-2 border border-gray-300 rounded-md" />
            </div>
            <button
              onClick={refresh}
              disabled={!ready || busy}
              className="inline-flex items-center px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:bg-gray-400"
            >
              <RefreshCw className={`w-4 h-4 mr-2 ${phase === 'waiting' ? 'animate-spin' : ''}`} />
              {phase === 'waiting' ? 'Waiting for the till…' : 'Refresh from Tally'}
            </button>
          </div>

          <div className={`mt-3 text-sm flex items-start ${fresh?.stale ? 'text-amber-700' : 'text-gray-500'}`}>
            {fresh?.stale && <AlertTriangle className="w-4 h-4 mr-1.5 mt-0.5 flex-none" />}
            {fresh
              ? <span>Tally data as of <b>{fresh.text}</b>{books?.transactionCount != null && ` · ${books.transactionCount} vouchers`}{fresh.stale && ' — anything entered since is not in it'}</span>
              : <span>Tally has not been read for these dates yet.</span>}
          </div>
        </div>
      </div>

      {phase === 'reconciling' && <div className="text-sm text-gray-500">Matching…</div>}

      {result && <MatchBoard key={resultKey} result={result} accountNumber={account} />}

      {aliases.length > 0 && (
        <details className="bg-white rounded-lg shadow px-4 py-3">
          <summary className="cursor-pointer font-semibold text-blue-900">What it has learned ({aliases.length})</summary>
          <p className="text-xs text-gray-500 mt-2">
            Names you have matched by hand. They rank the matcher&apos;s choices and drive the suggestions. Remove one if it is wrong.
          </p>
          <div className="mt-1 divide-y divide-gray-200">
            {aliases.map((a) => (
              <div key={a.id} className="flex items-center justify-between gap-4 py-2 text-sm">
                <span className="min-w-0">
                  <b>{a.bankParty}</b> in the bank = <b>{a.booksParty}</b> in Tally
                  <span className="ml-2 text-xs text-gray-500">{a.confirmed}×</span>
                </span>
                <button
                  onClick={() => forget(a.id)}
                  className="px-3 py-1 text-xs border border-gray-300 rounded-md text-gray-700 hover:bg-gray-50"
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
};

export default Reconciliation;
