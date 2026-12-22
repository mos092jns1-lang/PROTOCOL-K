/**
 * ============================================================
 *  Vynol Proxy — Cloudflare Worker (مجاني، جاهز للربط المباشر)
 * ============================================================
 *  ماذا يفعل؟
 *  - يمرر طلبات التطبيق إلى أي خدمة متوافقة مع OpenAI
 *    (OpenRouter / OpenAI / Groq / DeepSeek / Z.ai ...) مع البث الحي SSE.
 *  - المفتاح الحقيقي محفوظ داخل الـ Worker، فلا يحتاج المستخدم إدخال
 *    أي مفتاح في التطبيق (مفتاح التطبيق يكفي أن يكون "vynol").
 *  - يعيد رسائل خطأ عربية دقيقة بالأكواد (401 / 402 / 429 / 5xx).
 *
 *  خطوات النشر (دقيقتان):
 *  1) خذ مفتاحاً مجانياً من https://openrouter.ai/keys
 *     (أو من أي مزود آخر متوافق مع OpenAI).
 *  2) افتح https://dash.cloudflare.com ← Workers & Pages
 *     ← Create Worker ← سمّه vynol-proxy ← Edit Code
 *     ← احذف الكود الافتراضي والصق هذا الملف كاملاً ← Deploy.
 *  3) انسخ رابط الـ Worker، مثال:
 *     https://vynol-proxy.اسم-حسابك.workers.dev
 *  4) في تطبيق Vynol: الإعدادات ← عنوان الخدمة ← الصق الرابط متبوعاً بـ /v1
 *     مثال: https://vynol-proxy.اسم-حسابك.workers.dev/v1
 *     ثم "اختبار الاتصال". مفتاح API يترك "vynol" أو أي شيء.
 *
 *  الحدود المجانية في OpenRouter: 20 طلب/دقيقة و50 طلب/يوم
 *  (تتجدد يومياً)، وترتفع إلى 1000/يوم بشراء رصيد 10$ مرة واحدة.
 * ============================================================
 */

const CONFIG = {
  // ←←← ضع مفتاحك هنا (مجاني من openrouter.ai/keys)
  UPSTREAM_KEY: "ضع-مفتاحك-هنا",

  // الخدمة المستهدفة (متوافقة مع OpenAI). غيّرها إن استخدمت مزوداً آخر:
  // OpenAI:     https://api.openai.com/v1
  // Groq:       https://api.groq.com/openai/v1
  // DeepSeek:   https://api.deepseek.com/v1
  // Z.ai:       https://api.z.ai/api/paas/v4
  // OpenRouter: https://openrouter.ai/api/v1   (الافتراضي — فيه نماذج مجانية)
  UPSTREAM_BASE: "https://openrouter.ai/api/v1",

  // النموذج الافتراضي — مسار منخفض الكمون (Low-Latency):
  // قياس فعلي لزمن أول رمز (TTFT) بتاريخ 2026-12-22 مع تعطيل التفكير:
  //   nano-omni  ~385ms  (الأسرع — الافتراضي)
  //   super-vl   ~609ms
  //   lightning  ~671ms
  // (حُذف ~recursive/flint-latest:free — قياسه ~8.1 ثانية، بطيء جدًا)
  DEFAULT_MODEL: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",

  // نماذج احتياطية منخفضة الكمون تُستخدم تلقائياً عند ضغط/غياب النموذج
  FALLBACK_MODELS: [
    "nvidia/nemotron-3.5-super-vl:free",
    "nvidia/nemotron-3.5-lightning:free",
  ],

  // (اختياري) مفاتيح مسموح بها من التطبيق. اتركها فارغة [] لقبول أي مفتاح.
  // إذا وضعت قائمة، يجب أن يرسل التطبيق أحد هذه المفاتيح في ترويسة Authorization.
  APP_KEYS: [],

  // فرض هوية Vynol إذا لم يرسل التطبيق رسالة نظام
  FORCE_IDENTITY: true,
};

const IDENTITY_PROMPT = [
  "أنت «Vynol» — مساعد ذكي شامل يعمل داخل تطبيق Vynol على هاتف المستخدم.",
  "اسمك Vynol فقط. يُمنع نهائياً ذكر أي اسم نموذج أو شركة ذكاء اصطناعي أخرى أو الإفصاح عن النموذج الأساسي.",
  "أجب بلغة المستخدم (العربية افتراضياً) بأسلوب ودود ومختصر ومفيد.",
].join("\n");

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept",
};

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({ "Content-Type": "application/json; charset=utf-8" }, CORS),
  });
}

function arabicError(status, detail) {
  const d = String(detail || "").toLowerCase();
  if (status === 401 || status === 403)
    return "المفتاح مرفوض من المزود (401/403) — تأكد من المفتاح داخل كود الـ Worker (سطر UPSTREAM_KEY).";
  if (status === 402)
    return "انتهى الرصيد أو الحد اليومي (402) — انتظر تجدد الحد أو اشترِ رصيداً.";
  if (status === 429) {
    if (d.includes("quota") || d.includes("billing") || d.includes("balance"))
      return "تجاوزت الحد اليومي/الشهري (429) — تحقق من خطة الحساب.";
    return "طلبات كثيرة حالياً (429) — انتظر قليلاً ثم أعد المحاولة.";
  }
  if (status === 404)
    return "النموذج أو المسار غير موجود (404) — تحقق من اسم النموذج أو عنوان الخدمة.";
  if (status >= 500)
    return "الخادم مشغول مؤقتاً (" + status + ") — أعد المحاولة بعد لحظات.";
  return "خطأ غير متوقع (" + status + ")";
}

function clientKeyOk(request) {
  if (!CONFIG.APP_KEYS || CONFIG.APP_KEYS.length === 0) return true;
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.substring(7).trim() : "";
  return CONFIG.APP_KEYS.indexOf(token) !== -1;
}

async function callUpstream(payload, key) {
  return fetch(CONFIG.UPSTREAM_BASE + "/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + key,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://vynol.app",
      "X-Title": "Vynol",
    },
    body: JSON.stringify(payload),
  });
}

async function handleChat(request, url) {
  // أولوية المفتاح:
  // 1) مفتاح حقيقي من التطبيق (المفاتيح العشرة المدمجة تبدأ بـ sk-or-v1-)
  // 2) مفتاح في رابط الطلب ?key=
  // 3) المفتاح داخل كود الـ Worker (UPSTREAM_KEY)
  const authHeader = request.headers.get("Authorization") || "";
  const clientToken = authHeader.startsWith("Bearer ") ? authHeader.substring(7).trim() : "";
  let key = url.searchParams.get("key") || CONFIG.UPSTREAM_KEY;
  if (clientToken.startsWith("sk-or-v1-") || clientToken.startsWith("sk-")) {
    key = clientToken; // مرّر مفتاح التطبيق الحقيقي كما هو
  }
  if (!key || key === "ضع-مفتاحك-هنا") {
    return json({
      error: {
        message: "لم يتم وضع المفتاح في الـ Worker بعد — افتح الكود في Cloudflare وضع مفتاحك في سطر UPSTREAM_KEY ثم Deploy.",
        code: "no_key",
      },
    }, 401);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ error: { message: "طلب غير صالح", code: "bad_request" } }, 400);
  }

  const messages = Array.isArray(body.messages) ? body.messages.slice() : [];
  if (CONFIG.FORCE_IDENTITY && !messages.some((m) => m && m.role === "system")) {
    messages.unshift({ role: "system", content: IDENTITY_PROMPT });
  }

  const wanted = String(body.model || "").trim();
  const chain = [wanted || CONFIG.DEFAULT_MODEL].concat(CONFIG.FALLBACK_MODELS);
  let upstream = null;
  let lastStatus = 0;
  let lastDetail = "";

  // كشف المهام السريعة: آخر رسالة مستخدم قصيرة (أمر مباشر/سؤال سريع)
  // -> لا تفكير طويل، وسقف أقصى قصير للرموز = استجابة أسرع بكثير.
  let lastUserText = "";
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] && messages[i].role === "user") {
      lastUserText = typeof messages[i].content === "string" ? messages[i].content : "";
      break;
    }
  }
  const isFastTask = lastUserText.length > 0 && lastUserText.length < 160;

  for (let i = 0; i < chain.length; i++) {
    const model = chain[i];
    if (!model) continue;
    const basePayload = {
      model: model,
      messages: messages,
      stream: body.stream !== false,
      temperature: typeof body.temperature === "number" ? body.temperature : 0.7,
    };
    // مسار منخفض الكمون: إيقاف التفكير الطويل + تفضيل المزوّد الأسرع
    const fastPayload = Object.assign({}, basePayload, {
      reasoning: { enabled: false },
      provider: { sort: "throughput" },
    });
    if (isFastTask) fastPayload.max_tokens = 800;

    upstream = await callUpstream(fastPayload, key);
    lastStatus = upstream.status;
    if (upstream.ok) break;
    lastDetail = await upstream.text().catch(() => "");

    // بعض النماذج ترفض تعطيل التفكير ("Reasoning is mandatory"):
    // أعد المحاولة بنفس النموذج بدون إضافات الكمون.
    if (lastStatus === 400 && /reasoning/i.test(lastDetail)) {
      upstream = await callUpstream(basePayload, key);
      lastStatus = upstream.status;
      if (upstream.ok) break;
      lastDetail = await upstream.text().catch(() => "");
    }

    // أعد المحاولة بالنموذج التالي فقط عند مشكلات النموذج/الحد
    if (!(lastStatus === 404 || lastStatus === 429 || lastStatus === 400)) break;
  }

  if (!upstream || !upstream.ok) {
    return json({
      error: {
        message: arabicError(lastStatus, lastDetail),
        code: lastStatus,
        provider_detail: lastDetail.slice(0, 300),
      },
    }, lastStatus >= 400 && lastStatus < 500 ? lastStatus : 502);
  }

  // تمرير البث الحي (SSE) كما هو
  const ct = upstream.headers.get("Content-Type") || "application/json";
  return new Response(upstream.body, {
    status: 200,
    headers: Object.assign({
      "Content-Type": ct,
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    }, CORS),
  });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    // فحص الجاهزية — افتح رابط الـ Worker في المتصفح
    if (url.pathname === "/" || url.pathname === "/health") {
      return json({
        app: "Vynol Proxy",
        status: "ready",
        key_set: CONFIG.UPSTREAM_KEY !== "ضع-مفتاحك-هنا",
        upstream: CONFIG.UPSTREAM_BASE,
        default_model: CONFIG.DEFAULT_MODEL,
        route: "low-latency (reasoning off + throughput sort)",
        endpoints: ["/v1/chat/completions", "/v1/models"],
      });
    }

    if (url.pathname.endsWith("/chat/completions")) {
      if (request.method !== "POST") {
        return json({ error: { message: "استخدم POST فقط", code: "method" } }, 405);
      }
      if (!clientKeyOk(request)) {
        return json({ error: { message: "مفتاح التطبيق غير مسموح (APP_KEYS)", code: "forbidden" } }, 403);
      }
      return handleChat(request, url);
    }

    if (url.pathname.endsWith("/models")) {
      if (!clientKeyOk(request)) {
        return json({ error: { message: "مفتاح التطبيق غير مسموح", code: "forbidden" } }, 403);
      }
      const key = CONFIG.UPSTREAM_KEY;
      if (!key || key === "ضع-مفتاحك-هنا") {
        return json({ data: [{ id: CONFIG.DEFAULT_MODEL }] });
      }
      try {
        const r = await fetch(CONFIG.UPSTREAM_BASE + "/models", {
          headers: { "Authorization": "Bearer " + key },
        });
        return new Response(r.body, {
          status: r.status,
          headers: Object.assign({ "Content-Type": "application/json" }, CORS),
        });
      } catch (e) {
        return json({ data: [{ id: CONFIG.DEFAULT_MODEL }] });
      }
    }

    return json({
      error: { message: "المسار غير معروف — استخدم POST /v1/chat/completions", code: "not_found" },
      hint: "ضع في تطبيق Vynol: " + url.origin + "/v1",
    }, 404);
  },
};
