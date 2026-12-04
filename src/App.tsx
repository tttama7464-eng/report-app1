import { useEffect, useMemo, useState } from "react";
import "./App.css";

type Grade = "S" | "A" | "B" | "C";

const GRADES: Grade[] = ["S", "A", "B", "C"];

// AI が PDF を読んだ結果
type Result = {
  id: string;
  filename: string;
  name: string;
  // 出席番号（例：236A343）。読み取れなかったときは null
  studentNo: string | null;
  // AI が付けた評価（S は下の finalGrades で点数の順位から決め直す）
  grade: Grade;
  // AI が付けた点数（0〜100）。以前の形式で読み込んだものは null
  score: number | null;
  summary: string;
};

// S は内容で決める：AI の点数がこの点以上（「授業で紹介したいレベル」）のものだけ
const S_MIN_SCORE = 80;
// それでも多すぎないよう、S は読み込んだレポートのこの割合まで
const S_MAX_RATIO = 0.1;

// 1つずつ読むと遅いので、この件数ずつ同時に AI に送る（サーバー側も同時に2件まで）
const CONCURRENCY = 2;
// 1件あたりの待ち時間の上限（サーバー側は 90 秒 × 再試行1回）
const REQUEST_TIMEOUT_MS = 200 * 1000;
// サーバーが落ちて再起動している間などは、少し待ってからやり直す
const MAX_RETRIES = 2;
const RETRY_WAIT_MS = 30 * 1000;

const CONTINUE_HINT = "もう一度「AIに読ませる」を押すと続きから読みます";

type GradeAttempt =
  | { kind: "ok"; draft: Record<string, unknown> }
  | { kind: "unauthorized" }
  // サーバーに届かない・返事が壊れている（再起動中など）。待ってやり直す
  | { kind: "retry"; message: string }
  // retryable：時間切れなど、もう一度押せば読める見込みがあるもの
  | { kind: "fail"; message: string; retryable?: boolean };

async function postReport(file: File, password: string): Promise<GradeAttempt> {
  const fd = new FormData();
  fd.append("file", file);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const resp = await fetch(`${API_BASE_URL}/grade`, {
      method: "POST",
      headers: authHeaders(password),
      body: fd,
      signal: controller.signal,
    });
    if (resp.status === 401) return { kind: "unauthorized" };
    const text = await resp.text();
    let data: { ok?: boolean; error?: string; draft?: Record<string, unknown> };
    try {
      data = JSON.parse(text);
    } catch {
      return { kind: "retry", message: `サーバーから正しい返事がありませんでした（${resp.status}）` };
    }
    if (data.ok && data.draft) return { kind: "ok", draft: data.draft };
    if (resp.status >= 502) {
      return { kind: "retry", message: data.error || `サーバーのエラー（${resp.status}）` };
    }
    return { kind: "fail", message: data.error || `エラー（${resp.status}）` };
  } catch (e) {
    if (controller.signal.aborted) {
      return { kind: "fail", message: "時間がかかりすぎたので中止しました", retryable: true };
    }
    // ネットワークの切断など
    return { kind: "retry", message: `サーバーにつながりませんでした（${e instanceof Error ? e.message : e}）` };
  } finally {
    clearTimeout(timer);
  }
}

// AI は1件ずつ読むため、どれも A になりがち。S は点数が S_MIN_SCORE 以上のものから、
// 点数の高い順に全体の S_MAX_RATIO まで選ぶ（同点で上限を超えるときは、その点数の人は S にしない）。
// C（最低限を満たさない）と B は AI の判断をそのまま使う
function finalGrades(results: Result[]): Map<string, Grade> {
  const grades = new Map<string, Grade>();
  const scored = results.filter((r) => r.score != null && r.grade !== "C");
  const maxS = Math.floor(scored.length * S_MAX_RATIO);
  const candidates = scored
    .filter((r) => r.score! >= S_MIN_SCORE)
    .sort((a, b) => b.score! - a.score!);
  let cutoff = Infinity;
  if (candidates.length <= maxS) {
    cutoff = S_MIN_SCORE;
  } else if (maxS > 0) {
    // 上限に入りきる点数のうち、次の人と同点でない一番低い点数
    const boundary = candidates[maxS].score!;
    const fit = candidates.slice(0, maxS).filter((r) => r.score! > boundary);
    if (fit.length > 0) cutoff = fit[fit.length - 1].score!;
  }
  for (const r of results) {
    if (r.score == null) grades.set(r.id, r.grade);
    else if (r.grade === "C") grades.set(r.id, "C");
    else if (r.score >= cutoff) grades.set(r.id, "S");
    else grades.set(r.id, r.grade === "B" ? "B" : "A");
  }
  return grades;
}

// 開発中は別ポートのサーバー、本番は画面と同じサーバー（server.js が画面も返す）
const API_BASE_URL = import.meta.env.DEV
  ? import.meta.env.VITE_API_BASE_URL || "http://localhost:8787"
  : "";

type AppState = {
  assignmentName: string;
  // 提出者の出席番号（番号順）
  submitted: string[];
  results: Result[];
};

const STORAGE_KEY = "report-app:v1";
const PASSWORD_KEY = "report-app:password";

function savedPassword(): string {
  try {
    return localStorage.getItem(PASSWORD_KEY) ?? "";
  } catch {
    return "";
  }
}

function savePassword(password: string) {
  try {
    if (password) localStorage.setItem(PASSWORD_KEY, password);
    else localStorage.removeItem(PASSWORD_KEY);
  } catch {
    // 保存できなくても、その画面を開いている間は使える
  }
}

// 日本語の合言葉も送れるよう、ヘッダーに入れる前にエンコードする
const authHeaders = (password: string) => ({
  "X-App-Password": encodeURIComponent(password),
});

async function checkPassword(password: string): Promise<{ required: boolean; ok: boolean }> {
  const resp = await fetch(`${API_BASE_URL}/auth`, { headers: authHeaders(password) });
  return resp.json();
}

const EMPTY_STATE: AppState = {
  assignmentName: "",
  submitted: [],
  results: [],
};

// 出席番号は「英字1文字を含む7文字」（例：236A343）
const STUDENT_NO = /^(?=[0-9]*[A-Z][0-9]*$)[0-9A-Z]{7}$/;
// 番号の途中に入りうる区切り文字（23-6A343、236 A343 など）
const SEPARATOR = /[-‐ー−_\s.・]/;

// 全角→半角・大文字にそろえる
function normalize(text: string): string {
  return text.normalize("NFKC").toUpperCase();
}

// 1つの入力（例："23-6a343"）を出席番号の形にそろえる。形式が違えば null
function toStudentNo(token: string): string | null {
  const s = normalize(token).replace(new RegExp(SEPARATOR, "g"), "");
  return STUDENT_NO.test(s) ? s : null;
}

// ファイル名などの文章から出席番号を探す。区切り文字が間に入っていてもよい
function findStudentNo(text: string): string | null {
  const s = normalize(text);
  const isAlnum = (c: string | undefined) => !!c && /[0-9A-Z]/.test(c);
  for (let start = 0; start < s.length; start++) {
    if (!isAlnum(s[start]) || isAlnum(s[start - 1])) continue;
    let picked = "";
    let i = start;
    while (i < s.length && picked.length < 7) {
      if (isAlnum(s[i])) {
        picked += s[i++];
      } else if (SEPARATOR.test(s[i]) && picked && isAlnum(s[i + 1])) {
        i++;
      } else {
        break;
      }
    }
    if (picked.length === 7 && !isAlnum(s[i]) && STUDENT_NO.test(picked)) return picked;
  }
  return null;
}

const compareNo = (a: string, b: string) =>
  a.localeCompare(b, "ja", { numeric: true });

const sortNos = (nos: string[]) => [...new Set(nos)].sort(compareNo);

type OldDraft = { id: string; filename: string; name: string; grade: Grade; summary: string };

function loadState(): AppState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return EMPTY_STATE;
    const saved = JSON.parse(raw);
    // 以前の形式（drafts / pendingDrafts、number）で保存されたデータを引き継ぐ
    const oldResults = (saved.results ?? [
      ...Object.entries((saved.drafts ?? {}) as Record<string, OldDraft>).map(([n, d]) => ({
        ...d,
        number: n,
      })),
      ...((saved.pendingDrafts ?? []) as OldDraft[]),
    ]) as (OldDraft & {
      studentNo?: string | null;
      number?: number | string | null;
      score?: number | null;
    })[];
    const results: Result[] = oldResults.map((r) => ({
      id: r.id,
      filename: r.filename,
      name: r.name,
      studentNo: r.studentNo ?? (r.number != null ? String(r.number) : null),
      grade: r.grade,
      score: r.score ?? null,
      summary: r.summary,
    }));
    return {
      assignmentName: saved.assignmentName ?? "",
      submitted: sortNos(((saved.submitted ?? []) as (number | string)[]).map(String)),
      results,
    };
  } catch {
    return EMPTY_STATE;
  }
}

// "236A343 23-6B001, 236c120" のような入力を出席番号の配列にする
function parseStudentNos(input: string): { nos: string[]; invalid: string[] } {
  const nos: string[] = [];
  const invalid: string[] = [];
  for (const token of normalize(input).split(/[\s,、，]+/).filter(Boolean)) {
    const no = toStudentNo(token);
    if (no) nos.push(no);
    else invalid.push(token);
  }
  return { nos, invalid };
}

function downloadCsv(filename: string, rows: string[][]) {
  const csv = rows
    .map((r) => r.map((c) => `"${c.replace(/"/g, '""')}"`).join(","))
    .join("\r\n");
  // Excel で文字化けしないよう BOM を付ける
  const blob = new Blob(["﻿" + csv], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export default function App() {
  const [password, setPassword] = useState(savedPassword);
  const [status, setStatus] = useState<"checking" | "login" | "ready">("checking");

  useEffect(() => {
    checkPassword(savedPassword())
      .then(({ required, ok }) => setStatus(required && !ok ? "login" : "ready"))
      // サーバーに届かないときも画面は出す（AI の読み込みはサーバー側で合言葉を確かめる）
      .catch(() => setStatus("ready"));
  }, []);

  if (status === "checking") return null;
  if (status === "login") {
    return (
      <LoginScreen
        onLogin={(pw) => {
          savePassword(pw);
          setPassword(pw);
          setStatus("ready");
        }}
      />
    );
  }
  return (
    <MainApp
      password={password}
      onUnauthorized={() => {
        savePassword("");
        setStatus("login");
      }}
    />
  );
}

function LoginScreen(props: { onLogin: (password: string) => void }) {
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const { ok } = await checkPassword(input);
      if (ok) props.onLogin(input);
      else setError("合言葉が違います");
    } catch {
      setError("サーバーにつながりませんでした。少し待ってからもう一度お試しください。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="app">
      <div className="card login">
        <h1>レポート提出・評価管理</h1>
        <p className="hint">合言葉を入力してください。この端末では次回から入力不要です。</p>
        <div className="input-row">
          <input
            type="password"
            value={input}
            autoFocus
            placeholder="合言葉"
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && input) submit();
            }}
          />
          <button className="primary" onClick={submit} disabled={busy || !input}>
            {busy ? "確認中…" : "はじめる"}
          </button>
        </div>
        {error && <p className="errors">{error}</p>}
      </div>
    </div>
  );
}

function MainApp(props: { password: string; onUnauthorized: () => void }) {
  const [state, setState] = useState<AppState>(loadState);
  const [tab, setTab] = useState<"submission" | "grading">("submission");

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }, [state]);

  const update = (patch: Partial<AppState>) =>
    setState((s) => ({ ...s, ...patch }));

  // 出席番号 → AI が読み取った名前
  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of state.results) {
      if (r.studentNo && r.name && !map.has(r.studentNo)) map.set(r.studentNo, r.name);
    }
    return map;
  }, [state.results]);

  const resetAll = () => {
    if (confirm("提出記録・AIの評価をすべて消去します。よろしいですか？")) {
      setState(EMPTY_STATE);
    }
  };

  const exportCsv = () => {
    const grades = finalGrades(state.results);
    const rows: string[][] = [["出席番号", "名前", "AIの評価", "点数", "要約", "ファイル名"]];
    const sorted = [...state.results].sort((a, b) =>
      compareNo(a.studentNo ?? "￿", b.studentNo ?? "￿")
    );
    for (const r of sorted) {
      rows.push([
        r.studentNo ?? "",
        r.name,
        grades.get(r.id) ?? r.grade,
        r.score != null ? String(r.score) : "",
        r.summary,
        r.filename,
      ]);
    }
    downloadCsv(`${state.assignmentName || "レポート"}_AI評価.csv`, rows);
  };

  return (
    <div className="app">
      <header className="app-header">
        <h1>レポート提出・評価管理</h1>
        <div className="header-fields">
          <label>
            課題名
            <input
              type="text"
              value={state.assignmentName}
              placeholder="例：第3回レポート"
              onChange={(e) => update({ assignmentName: e.target.value })}
            />
          </label>
          <button className="secondary" onClick={exportCsv}>
            CSV出力
          </button>
          <button className="danger" onClick={resetAll}>
            リセット
          </button>
        </div>
      </header>

      <nav className="tabs">
        <button
          className={tab === "submission" ? "active" : ""}
          onClick={() => setTab("submission")}
        >
          ① 提出チェック
        </button>
        <button
          className={tab === "grading" ? "active" : ""}
          onClick={() => setTab("grading")}
        >
          ② 評価（S/A/B/C）
        </button>
      </nav>

      {tab === "submission" ? (
        <SubmissionTab
          submitted={state.submitted}
          names={names}
          onAdd={(nos) => update({ submitted: sortNos([...state.submitted, ...nos]) })}
          onRemove={(no) => update({ submitted: state.submitted.filter((x) => x !== no) })}
        />
      ) : (
        <GradingTab
          results={state.results}
          password={props.password}
          onUnauthorized={props.onUnauthorized}
          // 出席番号が分かった結果は ① の提出者にも加える
          onAdd={(result) =>
            setState((s) => ({
              ...s,
              results: [...s.results, result],
              submitted: result.studentNo
                ? sortNos([...s.submitted, result.studentNo])
                : s.submitted,
            }))
          }
          onStudentNo={(id, studentNo) =>
            setState((s) => ({
              ...s,
              results: s.results.map((r) => (r.id === id ? { ...r, studentNo } : r)),
              submitted: studentNo ? sortNos([...s.submitted, studentNo]) : s.submitted,
            }))
          }
          onRemove={(id) =>
            setState((s) => ({ ...s, results: s.results.filter((r) => r.id !== id) }))
          }
          onClear={() => update({ results: [] })}
        />
      )}
    </div>
  );
}

function SubmissionTab(props: {
  submitted: string[];
  names: Map<string, string>;
  onAdd: (nos: string[]) => void;
  onRemove: (no: string) => void;
}) {
  const { submitted, names } = props;
  const [input, setInput] = useState("");
  const [message, setMessage] = useState("");
  const [copied, setCopied] = useState(false);

  const handleAdd = () => {
    const { nos, invalid } = parseStudentNos(input);
    const notes: string[] = [];
    const dup = nos.filter((n) => submitted.includes(n));
    if (dup.length) notes.push(`登録済み: ${[...new Set(dup)].join(", ")}`);
    if (invalid.length) notes.push(`出席番号の形ではない入力: ${invalid.join(" ")}`);
    const added = nos.filter((n) => !submitted.includes(n));
    if (added.length) props.onAdd(added);
    setMessage(
      [added.length ? `${new Set(added).size}件追加しました` : "", ...notes]
        .filter(Boolean)
        .join(" ／ ")
    );
    setInput(invalid.join(" "));
  };

  const copySubmitted = async () => {
    try {
      await navigator.clipboard.writeText(
        submitted.map((no) => `${no}\t${names.get(no) ?? ""}`).join("\n")
      );
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      alert("コピーできませんでした");
    }
  };

  return (
    <section>
      <div className="card">
        <h2>提出した出席番号を入力</h2>
        <p className="hint">
          英字1文字を含む7文字の番号（例：236A343）。スペース・カンマ・改行区切りでまとめて入力できます。②でAIに読ませた分は自動で追加されます。
        </p>
        <div className="input-row">
          <textarea
            value={input}
            rows={2}
            placeholder="例：236A343 236A350"
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                handleAdd();
              }
            }}
          />
          <button className="primary" onClick={handleAdd} disabled={!input.trim()}>
            追加
          </button>
        </div>
        {message && <p className="message">{message}</p>}
      </div>

      <div className="card">
        <div className="card-title-row">
          <h2>提出者（番号順）：{submitted.length}人</h2>
          {submitted.length > 0 && (
            <button className="secondary small" onClick={copySubmitted}>
              {copied ? "コピーしました" : "コピー"}
            </button>
          )}
        </div>
        {submitted.length === 0 ? (
          <p className="hint">出席番号を入力すると、ここに番号順で並びます。</p>
        ) : (
          <table className="roster">
            <thead>
              <tr>
                <th>出席番号</th>
                <th>名前</th>
                <th aria-label="削除" />
              </tr>
            </thead>
            <tbody>
              {submitted.map((no) => (
                <tr key={no}>
                  <td className="roster-no">{no}</td>
                  <td>{names.get(no) ?? <span className="hint">—</span>}</td>
                  <td className="roster-del">
                    <button
                      className="link danger"
                      title="削除"
                      onClick={() => props.onRemove(no)}
                    >
                      ×
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {submitted.length > 0 && (
          <p className="hint">名前は②でAIが読み取ったものです。入力ミスは × で削除できます。</p>
        )}
      </div>
    </section>
  );
}

function GradingTab(props: {
  results: Result[];
  password: string;
  onUnauthorized: () => void;
  onAdd: (result: Result) => void;
  onStudentNo: (id: string, studentNo: string | null) => void;
  onRemove: (id: string) => void;
  onClear: () => void;
}) {
  const [files, setFiles] = useState<File[]>([]);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [errors, setErrors] = useState<string[]>([]);

  const run = async () => {
    // 読み込み済みのファイルは送らない（途中で止まったときに続きから読める・料金が二重にかからない）
    const done = new Set(props.results.map((r) => r.filename));
    const targets = files.filter((f) => !done.has(f.name));
    const skipped = files.length - targets.length;
    setErrors(skipped ? [`読み込み済みの${skipped}件は飛ばしました`] : []);
    if (targets.length === 0) {
      setFiles([]);
      return;
    }
    setProgress({ done: 0, total: targets.length });

    // 読み込み中に画面が消えると止まるので、対応している端末では画面を点けたままにする
    let wakeLock: WakeLockSentinel | null = null;
    try {
      wakeLock = (await navigator.wakeLock?.request("screen")) ?? null;
    } catch {
      // 対応していない端末では何もしない
    }

    let next = 0;
    let finished = 0;
    let stopped = false;
    const gradeOne = async (file: File, index: number) => {
      let attempt = await postReport(file, props.password);
      for (let retry = 1; attempt.kind === "retry" && retry <= MAX_RETRIES && !stopped; retry++) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_WAIT_MS));
        attempt = await postReport(file, props.password);
      }
      if (attempt.kind === "unauthorized") {
        // 合言葉が変わった場合など。入力し直してもらう
        if (!stopped) {
          stopped = true;
          alert("合言葉が違います。もう一度入力してください。");
          props.onUnauthorized();
        }
      } else if (attempt.kind === "ok") {
        const d = attempt.draft;
        const grade = d.grade as Grade;
        props.onAdd({
          id: `${Date.now()}-${index}-${file.name}`,
          filename: file.name,
          name: typeof d.name === "string" ? d.name : "",
          // ファイル名から探し、なければレポート冒頭の学籍番号（AI が読み取ったもの）から
          studentNo:
            findStudentNo(file.name) ??
            findStudentNo(typeof d.student_id === "string" ? d.student_id : ""),
          grade: GRADES.includes(grade) ? grade : "B",
          score: typeof d.score === "number" ? d.score : null,
          summary: typeof d.summary === "string" ? d.summary : "",
        });
      } else {
        const hint = attempt.kind === "retry" || attempt.retryable ? `。${CONTINUE_HINT}` : "";
        setErrors((prev) => [...prev, `${file.name}：${attempt.message}${hint}`]);
      }
      finished++;
      setProgress({ done: finished, total: targets.length });
    };
    const worker = async () => {
      while (!stopped && next < targets.length) {
        const index = next++;
        await gradeOne(targets[index], index);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker));

    wakeLock?.release().catch(() => {});
    setFiles([]);
    setProgress(null);
  };

  const busy = progress !== null;
  const unknown = props.results.filter((r) => !r.studentNo).length;
  const grades = useMemo(() => finalGrades(props.results), [props.results]);

  return (
    <section>
      <div className="card">
        <h2>PDFをAIで読み込む</h2>
        <p className="hint">
          提出されたPDFをまとめて選ぶと、AIが読んで評価（S/A/B/C）と要約を出します。出席番号はファイル名から自動で読み取ります。Sは、内容が特に優れたもの（AIの点数が{S_MIN_SCORE}点以上）に限り、多くても全体の{Math.round(S_MAX_RATIO * 100)}%までです。1件あたり1円未満の利用料がかかります。
        </p>
        <div className="input-row file-row">
          <input
            type="file"
            multiple
            accept="application/pdf"
            disabled={busy}
            onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
            key={busy ? "busy" : "idle"}
          />
          <button className="primary" onClick={run} disabled={busy || files.length === 0}>
            {busy
              ? `読んでいます… ${progress.done}/${progress.total}`
              : `AIに読ませる${files.length ? `（${files.length}件）` : ""}`}
          </button>
        </div>
        {busy && (
          <p className="warn-text">読み込み中は、画面を閉じたり別のアプリに切り替えたりしないでください。</p>
        )}
        {errors.length > 0 && (
          <ul className="errors">
            {errors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        )}
      </div>

      <div className="card">
        <div className="card-title-row">
          <h2>結果：{props.results.length}件</h2>
          {props.results.length > 0 && (
            <button
              className="secondary small"
              disabled={busy}
              onClick={() =>
                confirm(
                  "AIの結果をすべて消します（①の提出者一覧は残ります）。読み込み直すと、また利用料がかかります。よろしいですか？"
                ) && props.onClear()
              }
            >
              結果をすべて消す
            </button>
          )}
        </div>
        {unknown > 0 && (
          <p className="warn-text">
            出席番号を読み取れなかったものが{unknown}件あります。ファイル名を見て入力してください。
          </p>
        )}
        {props.results.length === 0 ? (
          <p className="hint">AIに読ませると、ここに結果が並びます。</p>
        ) : (
          <ul className="result-list">
            {props.results.map((r) => (
              <li key={r.id} className={r.studentNo ? "" : "no-number"}>
                <div className="result-head">
                  <span className={`badge grade-${grades.get(r.id)}`}>{grades.get(r.id)}</span>
                  <span className="result-name">
                    {r.name || r.filename}
                    {r.score != null && <span className="result-score">{r.score}点</span>}
                  </span>
                  <input
                    type="text"
                    className="result-number"
                    placeholder="出席番号"
                    defaultValue={r.studentNo ?? ""}
                    key={r.studentNo ?? ""}
                    onBlur={(e) => {
                      const value = e.target.value.trim();
                      const no = value ? toStudentNo(value) : null;
                      if (value && !no) {
                        alert("英字1文字を含む7文字の番号を入力してください（例：236A343）");
                        e.target.value = r.studentNo ?? "";
                        return;
                      }
                      if (no !== r.studentNo) props.onStudentNo(r.id, no);
                    }}
                    onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                  />
                  <button
                    className="link danger"
                    title="この結果を削除"
                    onClick={() => confirm("この結果を削除しますか？") && props.onRemove(r.id)}
                  >
                    ×
                  </button>
                </div>
                {!r.studentNo && <p className="result-file">{r.filename}</p>}
                <p className="result-summary">{r.summary}</p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
