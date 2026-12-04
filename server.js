// server.js

const crypto = require("crypto");
const path = require("path");
const express = require("express");
const cors = require("cors");
const multer = require("multer");
const OpenAI = require("openai");
require("dotenv").config();

const app = express();

// CORS（なんでも許可）
app.use(cors());
app.use(express.json());

const upload = multer({
  storage: multer.memoryStorage(),
  // OpenAI が1回に受け付ける PDF の上限（32MB）に合わせる
  limits: { fileSize: 30 * 1024 * 1024 },
});

const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
  // 1件が長く止まらないように（既定は10分×再試行2回）
  timeout: 90 * 1000,
  maxRetries: 1,
});

const MODEL = process.env.OPENAI_MODEL || "gpt-4.1-mini";

// 中間課題「人間のためのみち」の課題表と評価基準
const GRADING_PROMPT = `あなたは大学の授業「都市デザイン」のティーチングアシスタントです。
添付の PDF は学生が提出した中間課題のレポートです。文章だけでなく写真・スケッチなどの図も確認し、教員が最終判断するための「評価の下書き」を作成してください。

## 課題表
中間課題：「人間のためのみち」— 人間のための「みち」探し
「人間らしさ」がまちの表情に表れている「みち」を実際の都市空間の中から探してレポートする。
写真（又はスケッチ）、立地のレポートと、まちの表情をつくっているものが何なのか、何がデザインされているのかを分析してレポートにする（最低A4 1枚、pdf）。
写真は以前に撮ったものでも良いが、できれば最近自身で撮影したものを推奨。WEB写真やストリートビューなどから探した場合は出典を明示。スケッチやコラージュなど表現は自由。撮影時期も明示。
レポート冒頭に ①学籍番号 ②氏名 ③タイトル を明記。
ヒント：歩行空間、交通とランドスケープ（ヤン・ゲールに学ぶ）

## 評価基準
最も重要なのは「テーマについての論述」と「独創性」。
- S：テーマについての論述が深く、独創性が際立つ。授業で紹介したくなるレベル。
- A：テーマについてしっかり論述できている。ほとんどの学生はA。
- B：課題の最低限は満たしているが、テーマについての論述・独創性がAに届かない。
- C：空欄、内容が課題と全く関係ないなど、最低限が守れていないもののみ。
S〜Bは内容によるグラデーション。全体の分布の目安は「Aが最も多く、SとAを合わせて全体の約半分」。
写真の出典・撮影時期の書き忘れなど形式面の不足は、それだけでCにはせず missing に書き出すこと。

## 点数（score）
最終的な S/A の振り分けは、教員側で全レポートの score を比べて決める。そのため score は他のレポートと差がつくよう、次の配点で細かく採点すること。
- テーマについての論述（50点）：「人間らしさ」と「みち」の関係を、観察にもとづいて具体的・論理的に掘り下げているか。何がまちの表情をつくり、何がデザインされているかの分析の深さ。
- 独創性（30点）：場所の選び方、視点、分析の切り口、表現（写真・スケッチ・図）に本人ならではの発見や工夫があるか。
- 課題の要件と表現（20点）：写真・立地・出典・撮影時期など要件を満たし、読みやすくまとまっているか。
平均的な「しっかり書けている」レポートは60〜70点程度。80点以上は授業で紹介したいレベルに限る。全員に同じような点を付けず、1点単位で差をつけること。

## 出力
- student_id / name / title：レポート冒頭から読み取る。見つからなければ空文字。
- score：上の配点による合計点（0〜100の整数）。
- grade：S / A / B / C のいずれか。
- reason：その評価にした理由（150字以内、日本語）。テーマの論述と独創性に触れること。
- summary：レポートの要約（200字以内、日本語）。取り上げた「みち」の場所も含める。
- missing：課題表の要件のうち満たしていないもの（例：「撮影時期の記載なし」「立地の説明なし」「冒頭に学籍番号なし」）。なければ空配列。`;

const GRADING_SCHEMA = {
  type: "object",
  properties: {
    student_id: { type: "string" },
    name: { type: "string" },
    title: { type: "string" },
    score: { type: "integer" },
    grade: { type: "string", enum: ["S", "A", "B", "C"] },
    reason: { type: "string" },
    summary: { type: "string" },
    missing: { type: "array", items: { type: "string" } },
  },
  required: ["student_id", "name", "title", "score", "grade", "reason", "summary", "missing"],
  additionalProperties: false,
};

// 同時に AI に送る件数の上限。写真の多い大きな PDF を何件も同時に扱うと、
// 無料プランのメモリ（512MB）を超えてサーバーが落ちる
const MAX_CONCURRENT = 2;
let running = 0;
const waiting = [];

function acquireSlot() {
  if (running < MAX_CONCURRENT) {
    running++;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiting.push(resolve));
}

function releaseSlot() {
  const next = waiting.shift();
  if (next) next();
  else running--;
}

// 合言葉（Render の環境変数 APP_PASSWORD）。未設定なら誰でも使える
const APP_PASSWORD = process.env.APP_PASSWORD || "";

function passwordOk(req) {
  if (!APP_PASSWORD) return true;
  let given = "";
  try {
    // 日本語の合言葉も送れるよう、画面側で encodeURIComponent している
    given = decodeURIComponent(req.get("X-App-Password") || "");
  } catch {
    return false;
  }
  const hash = (s) => crypto.createHash("sha256").update(s).digest();
  return crypto.timingSafeEqual(hash(given), hash(APP_PASSWORD));
}

function requirePassword(req, res, next) {
  if (passwordOk(req)) return next();
  res.status(401).json({ ok: false, error: "合言葉が違います", auth: true });
}

// 合言葉が必要か・送られた合言葉が正しいかを返す
app.get("/auth", (req, res) => {
  res.json({ required: !!APP_PASSWORD, ok: passwordOk(req) });
});

// /grade に PDF を1件ずつ投げると、評価の下書きを返す
app.post("/grade", requirePassword, upload.single("file"), async (req, res) => {
  try {
    const file = req.file;
    if (!file) {
      return res.json({ ok: false, error: "ファイルがありません" });
    }

    // multer はファイル名を latin1 として扱うので UTF-8 に戻す
    const filename = Buffer.from(file.originalname, "latin1").toString("utf8");

    const isPdf =
      file.mimetype === "application/pdf" ||
      filename.toLowerCase().endsWith(".pdf");
    if (!isPdf) {
      return res.json({ ok: false, error: "PDF ではありません", filename });
    }

    // 無料プランのメモリ（512MB）を超えないよう、AI に送る件数を絞る
    await acquireSlot();
    let response;
    let uploaded = null;
    try {
      // PDF を文字列（base64）にして送るとファイルの約8倍のメモリを使うので、
      // いったん OpenAI にファイルとしてアップロードし、その ID で読ませる
      uploaded = await client.files.create({
        file: await OpenAI.toFile(file.buffer, filename, { type: "application/pdf" }),
        purpose: "user_data",
      });
      response = await client.responses.create({
        model: MODEL,
        input: [
          {
            role: "user",
            content: [
              {
                type: "input_file",
                file_id: uploaded.id,
              },
              {
                type: "input_text",
                text: GRADING_PROMPT,
              },
            ],
          },
        ],
        text: {
          format: {
            type: "json_schema",
            name: "report_grading",
            schema: GRADING_SCHEMA,
            strict: true,
          },
        },
      });
    } finally {
      releaseSlot();
      // 読み終わったファイルは OpenAI 側に残さない
      if (uploaded) {
        client.files.del(uploaded.id).catch((e) => console.error("file delete error:", e.message));
      }
    }

    let draft;
    try {
      draft = JSON.parse(response.output_text || "");
    } catch (e) {
      console.error("JSON parse error:", e);
      console.error("RAW:", (response.output_text || "").slice(0, 500));
      return res.json({
        ok: false,
        error: "AIの返したJSONの解析に失敗しました",
        filename,
      });
    }

    res.json({ ok: true, draft: { ...draft, filename } });
  } catch (err) {
    console.error("grade error:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

// ビルド済みの画面（npm run build で dist/ にできる）も同じサーバーから返す
const DIST_DIR = path.join(__dirname, "dist");
app.use(express.static(DIST_DIR));
app.get("*", (_req, res, next) => {
  res.sendFile(path.join(DIST_DIR, "index.html"), (err) => err && next());
});

// アップロードの失敗（大きすぎるファイルなど）も、画面が読める JSON で返す
app.use((err, _req, res, _next) => {
  console.error("request error:", err);
  const error =
    err.code === "LIMIT_FILE_SIZE"
      ? "ファイルが大きすぎます（30MBまで）"
      : err.message || "サーバーでエラーが起きました";
  res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : 500).json({ ok: false, error });
});

const PORT = process.env.PORT || process.env.RENDER_INTERNAL_PORT || 8787;

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
