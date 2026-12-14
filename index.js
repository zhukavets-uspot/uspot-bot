// ============================================================
// Uspot Notification Bot  — v3.1
// ============================================================
// Handles ALL notifications for Uspot:
//   • New booking  → master gets instant alert + booking button
//   • New booking  → client gets confirmation + booking button
//   • New booking  → shareholders get summary
//   • Status change → confirmed / declined / cancelled / completed
//   • Booking done → client gets review request with DIRECT booking link
//   • 24h before   → client reminder
//   • 1h before    → client reminder
//   • POST /notify → called by app for portfolio/review alerts
//   • POST /gcal/auth → Google Calendar OAuth for masters
//   • POST /gcal/sync → push confirmed booking to GCal
// ============================================================

require("dotenv").config();
const TelegramBot    = require("node-telegram-bot-api");
const { createClient } = require("@supabase/supabase-js");
const express        = require("express");
const cors           = require("cors");

// Founders bot runs in the same process
const { notifyFeedback, notifyModeration, notifyFounders, setReportProvider, setMainBot, processFoundersUpdate, setFoundersWebhook, deleteFoundersWebhook } = require("./founders-bot");

// ── Config ───────────────────────────────────────────────────
const BOT_TOKEN    = process.env.TELEGRAM_BOT_TOKEN;
const SUPABASE_URL = process.env.SUPABASE_URL || "https://heiyayufhuvlxhirgvyc.supabase.co";
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;
const PORT         = process.env.PORT || 3000;
const MINI_APP_URL = process.env.MINI_APP_URL || "https://uspot.netlify.app";
const MODERATION_URL = process.env.MODERATION_URL || "https://uspot-bot-production.up.railway.app/moderation";
/* Страница модерации открыта по прямому адресу и ходит в базу публичным
   ключом. Одобрять мастеров и салоны с открытой страницы нельзя, поэтому
   решения идут через бот и требуют ключа. Ссылку с ключом бот присылает
   фаундерам сам — вручную его вводить не нужно. */
const MODERATION_KEY = process.env.MODERATION_KEY || "";
const moderationLink = () =>
  MODERATION_KEY ? `${MODERATION_URL}?k=${encodeURIComponent(MODERATION_KEY)}` : MODERATION_URL;

// Google Calendar OAuth (set in Railway env vars)
const GCAL_CLIENT_ID     = process.env.GCAL_CLIENT_ID     || "";
const GCAL_CLIENT_SECRET = process.env.GCAL_CLIENT_SECRET || "";
const GCAL_REDIRECT_URI  = process.env.GCAL_REDIRECT_URI  || `https://uspot-bot-production.up.railway.app/gcal/callback`;

if (!BOT_TOKEN || !SUPABASE_KEY) {
  console.error("❌ Missing TELEGRAM_BOT_TOKEN or SUPABASE_SERVICE_KEY in environment");
  process.exit(1);
}

const BOT_WEBHOOK_BASE = process.env.BOT_WEBHOOK_BASE_URL || "https://uspot-bot-production.up.railway.app";

const bot = new TelegramBot(BOT_TOKEN, { polling: false });
setMainBot(bot);
const db  = createClient(SUPABASE_URL, SUPABASE_KEY);

// ════════════════════════════════════════════════════════════
// HELPERS
// ════════════════════════════════════════════════════════════

const dateRu = (iso) => {
  if (!iso) return "";
  const d = new Date(iso + "T12:00:00");
  const M = ["янв","фев","мар","апр","май","июн","июл","авг","сен","окт","ноя","дек"];
  return `${d.getDate()} ${M[d.getMonth()]}`;
};
const timeShort = (t) => (t || "").substring(0, 5);

/* ─── Журнал доставки ─────────────────────────────────────────────
   14 сентября Ilya спросил: получили ли клиенты напоминания? Ответить
   было нечем. Отметка reminded_1h_at ставится до отправки и остаётся,
   даже если Telegram отказал, а строка «reminder sent» писалась в лог
   в любом случае. «Отправили» и «дошло» были неразличимы.

   Теперь каждое сообщение о записи оставляет строку в notification_log
   (патч v26) с настоящим результатом: message_id или текст ошибки. По
   журналу бот сам проверяет, всё ли дошло (runDeliveryAudit), и каждое
   утро присылает фаундерам отчёт. */
// Отказ, который повтор не исправит: бота заблокировали, чата нет, аккаунт удалён
const isPermanentSendError = (e) => {
  const code = e?.response?.statusCode || e?.response?.body?.error_code;
  const text = `${e?.response?.body?.description || ""} ${e?.message || ""}`;
  return code === 403 ||
    /chat not found|user not found|bot was blocked|user is deactivated|PEER_ID_INVALID|can't initiate conversation/i.test(text);
};
let ledgerBroken = false;

/* Сообщение, которого не должно было быть. 29 октября клиент отказался
   от опросов, бот честно промолчал — а сверка не нашла строки в журнале
   и подняла фаундеров сигналом «сбой у нас: напишите Claude». Молчание
   по решению человека и молчание из-за поломки выглядели одинаково.
   Теперь намеренный пропуск тоже оставляет след, с пометкой причины. */
const SKIP_MARK = "skip:";
const logSkip = (bookingId, kind, reason, audience = "client") =>
  Promise.resolve(db.from("notification_log").insert({
    booking_id: bookingId || null, kind, audience, ok: false,
    error: SKIP_MARK + reason,
  })).then(({ error } = {}) => {
    if (error && !ledgerBroken) {
      ledgerBroken = true;
      console.error("📒 Журнал доставки не пишется (патч v26 применён?):", error.message);
    }
  });

const logDelivery = (meta, chatId, res) => {
  if (!meta || !meta.kind) return;
  Promise.resolve(db.from("notification_log").insert({
    booking_id: meta.booking_id || null,
    kind:       meta.kind,
    audience:   meta.audience || "client",
    chat_id:    chatId ? String(chatId) : null,
    ok:         !!res.msg,
    error:      res.error ? String(res.error).slice(0, 300) : null,
    message_id: res.msg?.message_id || null,
  })).then(({ error } = {}) => {
    if (error && !ledgerBroken) {
      ledgerBroken = true;   // один раз, иначе лог утонет
      console.error("📒 Журнал доставки не пишется (патч v26 применён?):", error.message);
    }
  }, (e) => console.error("📒 Журнал доставки:", e.message));
};

// ── Send a notification — contextual inline buttons only (no default keyboard) ──
// Возвращает { msg, error, permanent }; meta = { booking_id, kind, audience } — для журнала
const sendEx = async (chatId, text, inlineRows = [], meta = null) => {
  if (!chatId) {
    const res = { msg: null, error: "нет Telegram", permanent: true };
    logDelivery(meta, null, res);
    return res;
  }
  // Telegram requires numeric IDs; usernames must have @ prefix.
  // If stored without @, add it so Telegram can resolve the username.
  let id = String(chatId).trim();
  if (id && !/^\d+$/.test(id) && !id.startsWith("@") && !id.startsWith("-")) {
    id = "@" + id;
  }
  try {
    const msg = await bot.sendMessage(id, text, {
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: inlineRows.length ? { inline_keyboard: inlineRows } : undefined,
    });
    console.log(`✉️  Sent to ${id}: ${text.substring(0, 60)}…`);
    const res = { msg, error: null, permanent: false };   // нужен message_id, чтобы позже снять кнопки
    logDelivery(meta, id, res);
    return res;
  } catch (e) {
    const permanent = isPermanentSendError(e);
    /* Повторять безопасно, только если Telegram сам ответил «не принял»:
       429 (слишком часто) или 5xx. Сетевой сбой без ответа неоднозначен —
       сообщение могло и дойти, а повтор дал бы клиенту дубль. */
    const code = e?.response?.statusCode || e?.response?.body?.error_code || 0;
    const retryable = !permanent && (code === 429 || code >= 500);
    // "chat not found" usually means user hasn't started the bot yet — not a code bug
    if (permanent) {
      console.warn(`⚠️  Cannot reach ${id} — ${e.message}`);
    } else {
      console.error(`⚠️  send failed to ${id}:`, e.message);
    }
    const res = { msg: null, error: e.message, permanent, retryable };
    logDelivery(meta, id, res);
    return res;
  }
};
const send = async (chatId, text, inlineRows = [], meta = null) =>
  (await sendEx(chatId, text, inlineRows, meta)).msg || undefined;

/* Цена в сообщениях. Пока в записи лежала одна цифра, мастер видел
   «48 BYN» и не знал, что это 60 со скидкой: акция могла быть на
   услугу, а могла — на конкретное окно, и по сумме их не отличить.
   Теперь, если скидка была, показываем и её, и прежнюю цену. */
const priceTag = (b) => {
  const now = +(b && b.total_price) || 0;
  if (!now) return "—";
  const was = +(b && b.orig_price) || 0, pct = +(b && b.promo_pct) || 0;
  return `${now} BYN` + (pct > 0 && was > now ? ` · −${pct}% (было ${was})` : "");
};

// ── Alias kept for call-sites that pass action rows explicitly ───────────
const sendWithKeyboard = async (chatId, text, actionRows = [], meta = null) => {
  return send(chatId, text, actionRows, meta);
};

/* ─── Адрес мастера ───────────────────────────────────────────────
   В базе лежит сырая строка геокодера («58, улица Максима Богдановича,
   Комаровка, Советский район, Минск, 220123»). Клиенту в подтверждении
   и в календаре нужен человеческий вид и способ доехать — иначе адрес
   приходится искать, возвращаясь в приложение. Логика та же, что в
   приложении (fmtAddr), чтобы адрес выглядел одинаково везде.        */
const STREET_TYPES = [
  [/^улиц[аы]$/i, "ул."], [/^ул\.?$/i, "ул."],
  [/^проспе?кт$/i, "просп."], [/^просп\.?$/i, "просп."], [/^пр-?т$/i, "просп."],
  [/^переулок$/i, "пер."], [/^пер\.?$/i, "пер."],
  [/^бульвар$/i, "бул."], [/^б-?р$/i, "бул."],
  [/^шоссе$/i, "ш."], [/^площадь$/i, "пл."], [/^пл\.?$/i, "пл."],
  [/^набережная$/i, "наб."], [/^проезд$/i, "проезд"],
  [/^тракт$/i, "тракт"], [/^алле[яи]$/i, "аллея"],
  [/^микрорайон$/i, "мкр"], [/^мкр\.?$/i, "мкр"],
];
const abbrevType = (w) => { for (const [re, ab] of STREET_TYPES) if (re.test(w)) return ab; return null; };
const isHouse    = (t) => /^\d+[а-яa-z]?(\s*(к|корп|стр)\.?\s*\d+[а-яa-z]?)?$/i.test(t);
const isPostal   = (t) => /^\d{5,6}$/.test(t);
const isDistrict = (t) => /(^|[^\p{L}])(район|область|области|сельсовет)([^\p{L}]|$)/iu.test(t);
const isCountry  = (t) => /^(республика\s+)?беларусь$|^belarus$/i.test(t.trim());

const fmtAddr = (raw = "") => {
  const src = String(raw || "").trim();
  if (!src) return "";
  const parts = src.split(",").map((t) => t.trim()).filter(Boolean);
  if (parts.length < 2) return src;
  let house = null, street = null, city = null;
  const rest = [];
  for (const t of parts) {
    if (isPostal(t)) continue;
    if (isHouse(t)) { if (!house) house = t; continue; }
    if (isDistrict(t) || isCountry(t)) continue;
    const words = t.split(/\s+/);
    const first = abbrevType(words[0]), last = abbrevType(words[words.length - 1]);
    if (!street && (first || last)) {
      street = first ? first + " " + words.slice(1).join(" ")
                     : last  + " " + words.slice(0, -1).join(" ");
      continue;
    }
    rest.push(t);
  }
  if (!city && rest.length) city = rest[rest.length - 1];
  if (!street) {
    const clean = parts.filter((t) => !isPostal(t) && !isDistrict(t));
    return clean.slice(0, 2).join(", ") || src;
  }
  const streetHouse = house ? `${street}, ${house}` : street;
  return city ? `${city}, ${streetHouse}` : streetHouse;
};

// Адрес + маршрут одной строкой. Пусто, если адреса нет — лишней строки не будет.
/* Где состоится визит. У салона несколько точек, и адрес мастера —
   не всегда тот, куда едет клиент. Поэтому адрес из самой записи
   важнее: он зафиксирован в момент бронирования и не поедет, если
   салон потом переименует точку. */
const visitPlace = (b, m) => (b && b.address)
  ? { location: b.address, lat: b.address_lat ?? null, lng: b.address_lng ?? null }
  : m;

/* Короткая строка с местом — там, где карта ещё не нужна: запись
   только отправлена, мастер её не подтвердил. */
const addrShort = (b) => {
  const a = fmtAddr(b?.address || "");
  return a ? `📍 ${a}\n` : "";
};

const addrBlock = (m) => {
  const a = fmtAddr(m?.location || "");
  if (!a) return "";
  /* Показываем точку, а не строим маршрут. Человек сам решит, нужен ли
     ему маршрут, и откуда его строить — из дома, с работы или от метро.
     Прежние ссылки (rtext= у Яндекса, dir/ у Google) сразу открывали
     построение маршрута, и было непонятно, куда вообще смотреть.
     У Яндекса порядок координат обратный: сначала долгота. */
  const q = encodeURIComponent(a);
  const has = m?.lat && m?.lng;
  const ya = has
    ? `https://yandex.by/maps/?ll=${m.lng},${m.lat}&z=17&pt=${m.lng},${m.lat},pm2rdm`
    : `https://yandex.by/maps/?text=${q}`;
  const gg = has
    ? `https://www.google.com/maps/search/?api=1&query=${m.lat},${m.lng}`
    : `https://www.google.com/maps/search/?api=1&query=${q}`;
  return `📍 ${a}\n🗺 На карте: <a href="${ya}">Яндекс</a> · <a href="${gg}">Google</a>\n`;
};

/* Погасить карточки записи.
   Карточка «Новая запись!» висит с кнопками «Подтвердить» и «Другое
   время». Когда запись отменяют, она остаётся приглашать к действию,
   которого уже нет. Переписываем её на месте и снимаем кнопки.
   Карточек бывает несколько: у мастера, у директора и администраторов
   салона — поэтому помним и гасим все (confirm_msgs, патч v25). */
const cardRefsOf = (bk) => {
  const out = [];
  const add = (c, m) => {
    if (!c || !m) return;
    const ref = { c: String(c), m: Number(m) };
    if (!out.some((r) => r.c === ref.c && r.m === ref.m)) out.push(ref);
  };
  if (Array.isArray(bk?.confirm_msgs)) bk.confirm_msgs.forEach((r) => add(r?.c, r?.m));
  add(bk?.master_msg_chat, bk?.master_msg_id);
  return out;
};

const closeMasterCard = async (bookingId, headline, { tail = "", keyboard = null } = {}) => {
  try {
    // select("*"): до патча v25 колонки confirm_msgs нет, и явный список упал бы
    const { data: bk } = await db.from("bookings").select("*").eq("id", bookingId).single();
    const refs = cardRefsOf(bk);
    if (!refs.length) return;
    const text = `${headline}\n\n` + bookingCard(bk, bk.salon_id ? bk.master_name : null) +
      (tail ? `\n\n${tail}` : "");
    for (const r of refs) {
      try {
        await bot.editMessageText(text, {
          chat_id: r.c, message_id: r.m, parse_mode: "HTML",
          ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
        });
      } catch (e) {
        // «message is not modified» и «message to edit not found» — не беда
        if (!/not modified|not found/i.test(e.message || "")) {
          console.warn("Карточка мастера не обновлена:", e.message);
        }
      }
    }
    const patch = { master_msg_id: null, master_msg_chat: null };
    if (bk && "confirm_msgs" in bk) patch.confirm_msgs = null;
    await db.from("bookings").update(patch).eq("id", bookingId);
  } catch (e) {
    console.warn("Карточки записи не погашены:", e.message);
  }
};

/* Короткая карточка записи. Нужна везде, где мастер читает историю
   чата: после подтверждения бот раньше стирал все подробности и оставлял
   «Запись подтверждена» — две записи подряд выглядели одинаково, и было
   не понять, кто и на какое время. Теперь детали остаются на месте. */
const bookingCard = (bk, masterName = null) =>
  `👤 ${bk.client_name || "Клиент"}\n` +
  `💇 ${bk.service_name || "Услуга"}\n` +
  `📆 ${dateRu(bk.booked_date)}, ${timeShort(bk.booked_time)}\n` +
  `💳 ${priceTag(bk)}` +
  (masterName ? `\n👩‍🎨 ${masterName}` : "");

/* ─── Кто может подтвердить запись ────────────────────────────────
   Мастер — если у него есть Telegram. У салонной записи ещё директор
   (Telegram на строке салона) и администраторы (salon_role = 'admin').
   Мастера салона чаще всего без Telegram: раньше карточка о новой записи
   уходила только им — то есть никуда, и запись сгорала, хотя директор
   мог её подтвердить. Запрашиваем свежими, без кэша: Telegram
   администратора могли только что поменять. */
const confirmersFor = async (bk) => {
  const ids = [];
  const add = (id) => { const s = id ? String(id).trim() : ""; if (s && !ids.includes(s)) ids.push(s); };
  let salonId = bk.salon_id || null;
  if (bk.master_id) {
    const { data: m, error } = await db.from("masters")
      .select("telegram_user_id, salon_id").eq("id", bk.master_id).maybeSingle();
    if (error) console.error("Кто подтверждает (мастер):", error.message);
    add(m?.telegram_user_id);
    salonId = salonId || m?.salon_id || null;
  }
  if (salonId) {
    const [{ data: salon, error: e1 }, { data: admins, error: e2 }] = await Promise.all([
      db.from("masters").select("telegram_user_id").eq("id", salonId).maybeSingle(),
      db.from("masters").select("telegram_user_id")
        .eq("salon_id", salonId).eq("salon_role", "admin").not("telegram_user_id", "is", null),
    ]);
    if (e1) console.error("Кто подтверждает (салон):", e1.message);
    if (e2) console.error("Кто подтверждает (администраторы):", e2.message);
    add(salon?.telegram_user_id);
    (admins || []).forEach((a) => add(a.telegram_user_id));
  }
  return ids;
};

/* Разослать карточку «Подтвердить / Другое время» всем, кто может
   ответить, и запомнить сообщения, чтобы потом погасить их разом.
   У карточек прошлых напоминаний кнопки снимаем — отвечать на свежей,
   а не листать чат в поисках живой. */
const sendConfirmCards = async (bk, text, kind = "master_card") => {
  const to = await confirmersFor(bk);
  if (!to.length) return { delivered: 0, recipients: 0 };
  const { data: fresh } = await db.from("bookings").select("*").eq("id", bk.id).maybeSingle();
  const old = cardRefsOf(fresh || bk);
  const kb = [[
    { text: "✅ Подтвердить",  callback_data: `confirm_${bk.id}` },
    { text: "⏰ Другое время", callback_data: `suggest_${bk.id}` },
  ]];
  const refs = [];
  for (const id of to) {
    const sent = await send(id, text, kb, { booking_id: bk.id, kind, audience: "master" });
    if (sent?.message_id) refs.push({ c: String(sent.chat?.id ?? id), m: sent.message_id });
  }
  if (!refs.length) return { delivered: 0, recipients: to.length };
  for (const r of old) {
    if (!refs.some((n) => n.c === r.c)) continue;       // этому получателю новая не дошла — старую не трогаем
    bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: r.c, message_id: r.m }).catch(() => {});
  }
  const keep = old.filter((r) => !refs.some((n) => n.c === r.c));
  const all = [...refs, ...keep];
  let { error } = await db.from("bookings")
    .update({ master_msg_chat: all[0].c, master_msg_id: all[0].m, confirm_msgs: all }).eq("id", bk.id);
  if (error && /confirm_msgs/.test(error.message || "")) {
    // Патч v25 ещё не применён — запоминаем хотя бы одну карточку, как раньше
    ({ error } = await db.from("bookings")
      .update({ master_msg_chat: all[0].c, master_msg_id: all[0].m }).eq("id", bk.id));
  }
  if (error) console.error(`Карточки записи ${bk.id} не запомнены:`, error.message);
  return { delivered: refs.length, recipients: to.length };
};

// Имена и тексты от людей в HTML-сообщениях: «<» в имени ломал бы разметку
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/* Сообщение «мастер подтвердил» — одно на все пути: Realtime, сверка и
   проверка доставки. Раньше текст был скопирован в два места.
   Отметку client_confirm_notified_at вызывающий ставит захватом ДО
   отправки. Если Telegram отказал так, что повтор поможет (429, 5xx),
   отметку снимаем — повторит следующий проход. Постоянный отказ (бот
   заблокирован) оставляет отметку: об этом скажет проверка доставки. */
const sendConfirmationToClient = async (b, masterName = null) => {
  const mFull = await getMasterFull(b.master_id);
  const res = await sendEx(b.client_telegram_id,
    (b.reschedule_of
      ? `✅ <b>Запись перенесена по вашей просьбе</b>\n\n`
      : `✅ <b>Мастер подтвердил вашу запись!</b>\n\n`) +
    `👩‍🎨 ${masterName || mFull?.name || b.master_name || "Мастер"}\n` +
    `💇 ${b.service_name || "Услуга"}\n` +
    `📆 ${dateRu(b.booked_date)}, ${timeShort(b.booked_time)}\n` +
    `💳 ${priceTag(b)}\n` +
    addrBlock(visitPlace(b, mFull)) +
    (b.reschedule_of ? `\nЖдём вас в новое время! 💜` : `\nЖдём вас в Uspot! 💜`),
    [[
      { text: "📅 Перенести", callback_data: `reschedule_${b.id}` },
      { text: "❌ Отменить",  callback_data: `client_cancel_${b.id}` },
    ]],
    { booking_id: b.id, kind: "confirm" });
  if (!res.msg && res.retryable) await releaseClaim(b.id, "client_confirm_notified_at");
  return res;
};

/* ─── Захват права на отправку ────────────────────────────────────
   Каждое разовое сообщение о записи (подтверждение, напоминания, опрос)
   отправляется из двух мест: по событию Realtime и из сверки, которая
   чинит пропущенное. Оба раньше работали так: «посмотреть отметку →
   отправить → поставить отметку». Между «посмотреть» и «поставить»
   помещается второй отправитель — и клиент получает два сообщения.
   Именно так 3 сентября пришли подряд «Запись перенесена по вашей
   просьбе» и «Мастер подтвердил вашу запись» об одной записи.

   Лечится не проверкой, а захватом: отметка ставится ОДНИМ условным
   запросом «поставь, если пусто». База выполняет его атомарно, поэтому
   выигрывает ровно один отправитель, сколько бы их ни было и в каком бы
   порядке они ни пришли. Проигравший молчит.                        */
const claimOnce = async (bookingId, column) => {
  try {
    const { data, error } = await db.from("bookings")
      .update({ [column]: new Date().toISOString() })
      .eq("id", bookingId).is(column, null).select("id");
    if (error) { console.error(`claimOnce ${column}:`, error.message); return false; }
    return Array.isArray(data) && data.length > 0;
  } catch (e) { console.error(`claimOnce ${column}:`, e.message); return false; }
};

// Отправка не удалась — отпускаем захват, чтобы сообщение ушло со следующей сверкой
const releaseClaim = async (bookingId, column) => {
  try { await db.from("bookings").update({ [column]: null }).eq("id", bookingId); } catch (e) {}
};

/* ─── Временны́е границы ──────────────────────────────────────────
   Мастеру нужно время доехать: запись «через пятнадцать минут» ставит
   его в положение, из которого нет выхода. И симметрично — отмена за
   десять минут до визита оставляет окно пустым, заработать в него уже
   нельзя. Обе границы проверяются здесь, на сервере: клиент — сторона
   недоверенная, любые ограничения в интерфейсе обходятся.

   Мастера и салоны границы не касаются: они распоряжаются своим
   временем сами, в том числе в форс-мажоре.                         */
const BOOK_LEAD_MIN     = 60;    // записаться можно не позже чем за час
const CHANGE_CUTOFF_MIN = 120;   // отменить или перенести — не позже чем за два часа

// Сколько минут осталось до начала записи (минус — уже началась)
const minutesUntil = (dateIso, timeStr) => {
  const t = String(timeStr || "00:00").slice(0, 5);
  const startUtcMs = new Date(`${dateIso}T${t}:00+03:00`).getTime();   // Минск круглый год UTC+3
  return Math.round((startUtcMs - Date.now()) / 60000);
};

const humanLead = (min) => {
  if (min % 60 === 0) {
    const h = min / 60;
    return h === 1 ? "час" : h < 5 ? `${h} часа` : `${h} часов`;
  }
  return `${min} минут`;
};

/* Поздно ли клиенту менять запись. Возвращает текст отказа или null.
   Отказ обязан давать выход: человек с настоящим форс-мажором должен
   иметь возможность достучаться, а не упереться в стену. */
const tooLateToChange = async (bookingId, what = "отменить") => {
  const { data: bk } = await db.from("bookings")
    .select("booked_date, booked_time, status, service_name").eq("id", bookingId).single();
  if (!bk) return null;
  if (bk.status === "cancelled" || bk.status === "declined") return null;
  /* Неподтверждённую запись клиент волен отменить в любой момент: мастер
     время за ним не держит, а бот сам предупреждает клиента, что ответа
     нет, и предлагает отменить. Упираться тут в «поздно» было бы нечестно. */
  if (bk.status === "pending") return null;
  const left = minutesUntil(bk.booked_date, bk.booked_time);
  if (left >= CHANGE_CUTOFF_MIN) return null;
  const when = left < 0 ? "уже началась" : `начнётся через ${left} мин`;
  return `⏳ <b>Поздно ${what}</b>\n\n` +
    `Запись ${when}. Менять её можно не позже чем за ${humanLead(CHANGE_CUTOFF_MIN)} до начала — ` +
    `мастер уже держит для вас время и не успеет занять окно.\n\n` +
    `Если случился форс-мажор — напишите нам, разберёмся вручную.`;
};
const forceMajeureKb = (bookingId) => ([[
  { text: "✉️ Написать нам", web_app: { url: `${MINI_APP_URL}?startapp=help_${bookingId}` } },
]]);

/* ─── Поиск свободных окон мастера ────────────────────────────────
   Нужен для переноса по инициативе мастера: бот предлагает конкретные
   времена, а не отправляет мастера искать их вручную. Учитывает недельный
   шаблон, переопределения на конкретную дату и уже занятое время.
   Возвращает первые `count` окон начиная с завтрашнего дня.            */
const minutesOf = (t) => { const [h, m] = String(t || "0:0").split(":").map(Number); return h * 60 + (m || 0); };
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

const freeSlotsFor = async (masterId, durMin = 60, count = 6, daysAhead = 14, skipBookingId = null, perDay = 0) => {
  if (!masterId) return [];
  const [{ data: week }, { data: overrides }] = await Promise.all([
    db.from("master_schedule").select("day_of_week, is_working, start_time, end_time").eq("master_id", masterId),
    db.from("master_schedule_dates").select("date, is_working, start_time, end_time").eq("master_id", masterId),
  ]);
  const weekMap = {};
  (week || []).forEach((r) => { weekMap[r.day_of_week] = r; });
  const ovMap = {};
  (overrides || []).forEach((r) => { ovMap[r.date] = r; });

  const fromIso = minskDateStr(1);                         // с завтрашнего дня
  const toIso   = minskDateStr(daysAhead);
  const { data: booked } = await db.from("bookings")
    .select("id, booked_date, booked_time, duration_min")
    .eq("master_id", masterId).gte("booked_date", fromIso).lte("booked_date", toIso)
    .not("status", "in", "(cancelled,declined)");
  const busyByDate = {};
  (booked || []).forEach((b) => {
    if (skipBookingId && b.id === skipBookingId) return;    // саму переносимую запись не учитываем
    (busyByDate[b.booked_date] ||= []).push({
      s: minutesOf(b.booked_time), e: minutesOf(b.booked_time) + (+b.duration_min || 60),
    });
  });

  const out = [];
  for (let d = 1; d <= daysAhead && out.length < count; d++) {
    const iso = minskDateStr(d);
    const jsDay = new Date(iso + "T12:00:00").getDay();
    const dow = jsDay === 0 ? 6 : jsDay - 1;               // 0 = понедельник
    const row = ovMap[iso] || weekMap[dow];
    if (!row || row.is_working === false) continue;
    const from = minutesOf(row.start_time || "09:00");
    const to   = minutesOf(row.end_time   || "18:00");
    const busy = busyByDate[iso] || [];
    /* perDay ограничивает число окон с одного дня. Без него мастеру
       предлагались шесть подряд идущих получасовок одного утра — выбирать
       по сути не из чего. С разбросом видно разные дни и время суток. */
    const dayHits = [];
    for (let t = from; t + durMin <= to; t += 30) {
      if (busy.some((b) => b.s < t + durMin && b.e > t)) continue;
      dayHits.push(hhmm(t));
    }
    if (!dayHits.length) continue;
    const take = perDay > 0 ? Math.min(perDay, dayHits.length) : dayHits.length;
    // Берём равномерно по дню: утро, середина, вечер — а не первые подряд
    for (let k = 0; k < take && out.length < count; k++) {
      const idx = take === 1 ? 0 : Math.round((k * (dayHits.length - 1)) / (take - 1));
      out.push({ date: iso, time: dayHits[idx] });
    }
  }
  return out;
};

/* Мёртвая привязка календаря.
   invalid_grant означает, что refresh-токен больше не действует: доступ
   отозвали, токен протух (выданные, пока приложение было в режиме
   тестирования, живут 7 дней) или аккаунт удалён. Такой токен не
   «полечится» повторной попыткой — раньше бот молча долбился в него
   каждые 10 минут и засорял логи, а владелец не знал, что синхронизация
   давно умерла. Теперь: убираем запись и один раз зовём переподключиться. */
const deadGrantNotified = new Set();
const isDeadGrant = (e) => {
  const t = `${e?.message || ""} ${JSON.stringify(e?.response?.data || {})}`;
  return /invalid_grant|Token has been expired or revoked|unauthorized_client/i.test(t);
};
const dropDeadGrant = async (tgId, where = "") => {
  const id = String(tgId || "");
  if (!id) return;
  try { await db.from("master_gcal_tokens").delete().eq("master_telegram_id", id); } catch (e) {}
  console.warn(`🔌 GCal: привязка ${id} мертва (${where}) — удалена, нужно переподключение`);
  if (deadGrantNotified.has(id)) return;
  deadGrantNotified.add(id);
  // Кому вообще принадлежит эта привязка: мастеру, клиенту или никому
  let owner = null;
  try {
    const { data: m } = await db.from("masters").select("id").eq("telegram_user_id", id).limit(1);
    if (m?.length) owner = "master";
    else {
      const { data: c } = await db.from("clients").select("telegram_user_id").eq("telegram_user_id", id).limit(1);
      if (c?.length) owner = "client";
    }
  } catch (e) {}
  if (!owner) return;                       // осиротевшая тестовая привязка — молча убрали
  try {
    await send(id,
      `⚠️ <b>Google Календарь отключился</b>\n\n` +
      `Google отозвал доступ — так бывает, если сменился пароль или доступ убрали в настройках аккаунта.\n\n` +
      `Записи в календарь пока не попадают. Подключить заново: ` +
      (owner === "master" ? `<b>Профиль → Google Календарь</b>.` : `<b>Профиль → Google Календарь</b> в Uspot.`));
  } catch (e) {}
};

// Мастер целиком — для сообщений, где нужен ещё и адрес
const masterCache1h = new Map();
const getMasterFull = async (masterId) => {
  if (!masterId) return null;
  const hit = masterCache1h.get(masterId);
  if (hit && Date.now() - hit.t < 60 * 60 * 1000) return hit.m;
  const { data } = await db.from("masters")
    .select("name, telegram_user_id, location, city, lat, lng, salon_id").eq("id", masterId).single();
  masterCache1h.set(masterId, { m: data || null, t: Date.now() });
  return data || null;
};

// ── Shareholders ─────────────────────────────────────────────────────────
const getShareholderIds = async (field = "notify_bookings") => {
  try {
    const { data } = await db.from("shareholders").select("telegram_id").eq(field, true);
    /* В таблице лежат заглушки вида «<<zhukavets>>» — по ним бот при каждой
       записи шесть раз писал в пустоту и засорял лог. Берём только числовые id. */
    return [...new Set((data || []).map((r) => String(r.telegram_id || "").trim()).filter((id) => /^\d+$/.test(id)))];
  } catch (e) { return []; }
};

/* Приветствие не чаще раза в минуту на чат. 13 сентября клиентка семь раз
   за четыре секунды нажала «Включить уведомления» (кнопка на экране не
   менялась после нажатия) и получила семь одинаковых «Привет». */
const greetedAt = new Map();
/* Ограничитель приветствий. Ключ — чат И вид приветствия: служебное
   «уведомления включены» и обычное «добро пожаловать» это разные
   письма, и одно не должно глушить другое. 28 октября ровно так и
   вышло: из приложения прилетел /start notify, израсходовал минуту,
   и четыре живых /start подряд остались без ответа. */
const greetOnce = (chatId, kind = "main") => {
  const now = Date.now(), key = `${chatId}:${kind}`;
  for (const [k, t] of greetedAt) if (now - t > 60 * 1000) greetedAt.delete(k);
  if (greetedAt.has(key)) return false;
  greetedAt.set(key, now);
  return true;
};

// ════════════════════════════════════════════════════════════
// /start — keyboard + welcome
// ════════════════════════════════════════════════════════════
/* Один обработчик на все виды «старта». Раньше их было два, и оба
   с узкими шаблонами: `/start` с хвостом (так приходит любая ссылка
   вида t.me/бот?start=…) и `/start@UspotTG_bot` не подходили ни под
   один — бот молчал, и человек видел, что «ничего не происходит».  */
bot.onText(/^\/start(?:@\w+)?(?:\s+(.+))?$/, async (msg, match) => {
  const chatId = msg.chat.id;
  const name   = msg.from?.first_name || "друг";
  const payload = String((match && match[1]) || "").trim();
  console.log(`👋 /start from ${chatId} (${name})${payload ? ` payload=${payload}` : ""}`);

  /* Кнопку меню ставим ДО защиты от повтора. Она и есть постоянный вход
     в приложение, ставится идемпотентно, и именно её отсутствие читается
     как «бот сломался»: человек жмёт на меню внизу — и ничего. Раньше
     повторный /start в ту же минуту выходил из обработчика раньше, чем
     до неё доходило. */
  try {
    await bot.setChatMenuButton({
      chat_id: chatId,
      menu_button: { type: "web_app", text: "Uspot", web_app: { url: MINI_APP_URL } },
    });
  } catch (e) {
    console.warn("⚠️  setChatMenuButton failed:", e.message);
  }

  /* А вот приветствие — один раз в минуту: человек нажимает «старт»
     дважды подряд, и два одинаковых письма выглядят глупо. */
  const kind = payload === "notify" ? "notify" : "main";
  if (!greetOnce(chatId, kind)) {
    console.log(`↩️  Повторное /start (${kind}) от ${chatId} — приветствие не шлём`);
    return;
  }

  if (payload === "notify") {
    await send(chatId,
      `👋 Привет, ${name}!\n\n` +
      `Теперь вы будете получать уведомления от <b>Uspot</b>:\n\n` +
      `✅ Подтверждение записей\n` +
      `⏰ Напоминания за 24 ч и за 1 ч\n` +
      `✨ Статус после сеанса\n\n` +
      `Возвращайтесь в приложение — всё готово! 💜`
    );
    return;
  }

  /* Хвост ссылки передаём в приложение: человек пришёл по ссылке
     мастера и должен попасть к нему, а не в общий каталог. */
  const appUrl = payload ? `${MINI_APP_URL}?startapp=${encodeURIComponent(payload)}` : MINI_APP_URL;
  try {
    await bot.sendMessage(chatId,
      `👋 Привет, ${name}! Добро пожаловать в <b>Uspot</b> — сервис записи к мастерам красоты Минска.\n\n` +
      `Выберите, как хотите открыть приложение 👇`,
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: "📅 Записаться к мастеру", web_app: { url: appUrl } }],
            [{ text: "💼 Вход для Мастера Uspot", web_app: { url: MINI_APP_URL + "?startapp=master" } }],
          ],
        },
      }
    );
  } catch (e) {
    console.error(`⚠️  /start reply failed for ${chatId}:`, e.message);
  }
});

// ── /test_notify — diagnostic endpoint via bot command ─────────────────
/* /id — человек узнаёт свой Telegram ID.
   Салон вводит его, чтобы привязать мастера или администратора: без ID
   мастер не получает уведомлений о записях и не видит своё расписание. */
bot.onText(/\/id/, async (msg) => {
  const id = msg.from?.id;
  const name = msg.from?.first_name || "";
  await send(msg.chat.id,
    `🆔 <b>Ваш Telegram ID</b>\n\n<code>${id}</code>\n\n` +
    `${name ? name + ", п" : "П"}ередайте это число администратору салона — ` +
    `он привяжет его к вашей карточке, и вам начнут приходить уведомления о записях.`
  );
});

bot.onText(/\/test_notify/, async (msg) => {
  const chatId = msg.chat.id;
  await send(chatId,
    `🧪 <b>Тест уведомлений Uspot</b>\n\n` +
    `✅ Бот работает\n` +
    `✅ Соединение с Telegram установлено\n` +
    `📡 Проверяем Supabase Realtime…`
  );
  // Quick DB ping
  try {
    const { data, error } = await db.from("bookings").select("id").limit(1);
    if (error) throw error;
    await send(chatId, `✅ Supabase DB: OK\n✅ Realtime: активен\n\n🎉 Всё работает! Уведомления будут приходить автоматически.`);
  } catch (e) {
    await send(chatId, `❌ Supabase DB ошибка: ${e.message}\n\nПроверьте SUPABASE_SERVICE_KEY в Railway.`);
  }
});

// ════════════════════════════════════════════════════════════
// REALTIME RESILIENCE
// Supabase channels die on "heartbeat timeout" / socket close and do NOT
// recover on their own. When that happened silently on 2026-08-25, every new
// booking stopped notifying the master AND stopped syncing to Google Calendar
// until the process was restarted. These helpers resubscribe on failure and a
// watchdog re-checks state periodically (a dead socket does not always fire
// the status callback).
// ════════════════════════════════════════════════════════════
const rtRetries = {};
// Bookings this process has already announced to the master. Used by the
// reconciler below so a repair sweep never double-alerts.
const handledBookings = new Set();
const BOOT_AT = new Date().toISOString();
/* Переподписка съедала сама себя. subXxx() удаляет старый канал, тот
   отдаёт статус CLOSED, его же обработчик видит CLOSED и планирует ещё
   одну переподписку — и так по кругу. Сверху сторож каждые две минуты
   добавлял свои. Каналы копились, и одно изменение записи приходило
   клиенту столько раз, сколько их накопилось: отсюда двойные сообщения.

   Лечим тремя вещами: у каждого канала есть поколение, отклик старого
   поколения игнорируется; одновременная переподписка блокируется флагом;
   и на всякий случай события отсеиваются по (запись + статус). */
const rtGeneration = {};
const rtResubBusy  = {};
const rtStatus = (label, resubscribe, gen) => (status, err) => {
  if (gen !== rtGeneration[label]) return;          // отклик отменённого канала
  if (status === "SUBSCRIBED") {
    rtRetries[label] = 0;
    rtResubBusy[label] = false;
    console.log(`✅ Realtime: listening for ${label}`);
    return;
  }
  console.error(`❌ Realtime ${label}: ${status}`, err?.message || "");
  if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
    // Попытка закончилась неудачей — снимаем флаг, иначе и сторож, и
    // повторная попытка окажутся заблокированы навсегда
    rtResubBusy[label] = false;
    const n = rtRetries[label] = (rtRetries[label] || 0) + 1;
    const delay = Math.min(5000 * n, 60000);
    console.log(`🔁 Realtime ${label}: reconnecting in ${delay / 1000}s (attempt ${n})`);
    setTimeout(resubscribe, delay);
  }
};

/* Отсев повторов. Даже если каналов почему-то окажется два, один и тот
   же переход записи не будет объявлен дважды. Ключ живёт 10 минут —
   этого хватает на любые задержки доставки. */
const rtSeen = new Map();
const rtFirstTime = (key) => {
  const now = Date.now();
  for (const [k, t] of rtSeen) if (now - t > 10 * 60 * 1000) rtSeen.delete(k);
  if (rtSeen.has(key)) { console.warn(`↩️  Повтор события пропущен: ${key}`); return false; }
  rtSeen.set(key, now);
  return true;
};

// ════════════════════════════════════════════════════════════
// SUPABASE REALTIME — New booking (INSERT)
// Bug #1: verify realtime is active, log on subscribe
// ════════════════════════════════════════════════════════════
let chNewBookings = null;
const subNewBookings = () => {
  const gen = (rtGeneration["new bookings"] = (rtGeneration["new bookings"] || 0) + 1);
  rtResubBusy["new bookings"] = true;
  if (chNewBookings) { try { db.removeChannel(chNewBookings); } catch (e) {} }
  chNewBookings = db.channel("uspot-new-bookings")
  .on("postgres_changes", {
    event: "INSERT",
    schema: "public",
    table: "bookings",
  }, async (payload) => {
    const b = payload.new;
    if (b.client_name?.startsWith("🔒")) return; // skip manual blocks
    if (!rtFirstTime(`new:${b.id}`)) return;
    handledBookings.add(b.id);
    console.log("📥 New booking:", b.id, "status:", b.status, "master_id:", b.master_id, "client_tg:", b.client_telegram_id);

    const date  = dateRu(b.booked_date);
    const time  = timeShort(b.booked_time);
    const price = priceTag(b);

    // Resolve master Telegram ID
    let masterTgId = null, masterName = b.master_name || "Мастер";
    if (b.master_id) {
      const { data: m, error: me } = await db.from("masters")
        .select("name, telegram_user_id").eq("id", b.master_id).single();
      if (me) console.error("Master lookup error:", me.message);
      if (m) { masterTgId = m.telegram_user_id; masterName = m.name || masterName; }
    }
    console.log(`  → masterTgId: ${masterTgId}, clientTgId: ${b.client_telegram_id}`);

    if (b.status === "pending") {
      // Мастеру и администраторам салона: подтвердить или предложить другое время
      // Перенос показываем как перенос: видно, что было и что стало
      let wasLine = "";
      if (b.reschedule_of) {
        const { data: prev } = await db.from("bookings")
          .select("booked_date, booked_time").eq("id", b.reschedule_of).single();
        if (prev) wasLine = `📅 Было: ${dateRu(prev.booked_date)}, ${timeShort(prev.booked_time)}\n`;
      }
      /* Карточку получают все, кто может ответить. Имя мастера пишем для
         салонной записи: директору важно, к кому пришёл клиент. Карточки
         запоминаются — если запись отменят, погасим их сразу. */
      const cards = await sendConfirmCards(b,
        (b.reschedule_of ? `📅 <b>Клиент просит перенести запись</b>\n\n` : `📅 <b>Новая запись!</b>\n\n`) +
        `👤 ${b.client_name || "Клиент"}\n` +
        `💇 ${b.service_name || "Услуга"}\n` +
        wasLine +
        `${b.reschedule_of ? "📅 Стало: " : "📆 "}${date}, ${time}\n` +
        addrShort(b) +
        `💳 ${price}\n` +
        (b.salon_id ? `👩‍🎨 ${masterName}\n` : "") +
        `\n` +
        (b.reschedule_of ? `Подтвердите перенос или предложите другое время:`
                         : `Подтвердите или предложите другое время:`)
      );
      if (!cards.recipients) {
        // Сигнал фаундерам об этом уйдёт из сверки неподтверждённых записей
        console.warn(`⚠️  Запись ${b.id}: подтвердить некому — ни у мастера, ни у салона нет Telegram`);
      }
      // Client: waiting
      if (b.client_telegram_id) {
        await send(b.client_telegram_id,
          (b.reschedule_of ? `⏳ <b>Запрос на перенос отправлен</b>\n\n` : `⏳ <b>Запись отправлена!</b>\n\n`) +
          `👩‍🎨 ${masterName}\n` +
          `💇 ${b.service_name || "Услуга"}\n` +
          `📆 ${date}, ${time}\n` +
          addrShort(b) +
          `💳 ${price}\n\n` +
          `Мастер подтвердит запись в ближайшее время. Мы сразу сообщим вам! 💜`,
          [], { booking_id: b.id, kind: "created" }
        );
      }
    } else {
      // Already confirmed (legacy / fallback)
      if (masterTgId) {
        await send(masterTgId,
          `📅 <b>Новая запись!</b>\n\n` +
          `👤 ${b.client_name || "Клиент"}\n` +
          `💇 ${b.service_name || "Услуга"}\n` +
          `📆 ${date}, ${time}\n` +
          addrShort(b) +
          `💳 ${price}`,
          [], { booking_id: b.id, kind: "master_new", audience: "master" }
        );
      }
      /* Подтверждение ставит ту же отметку, что и обычное «мастер подтвердил»:
         иначе проверка доставки сочла бы, что клиенту не сообщили, и
         отправила бы второе сообщение. */
      if (b.client_telegram_id && await claimOnce(b.id, "client_confirm_notified_at")) {
        await sendWithKeyboard(b.client_telegram_id,
          `✅ <b>Запись подтверждена!</b>\n\n` +
          `👩‍🎨 ${masterName}\n` +
          `💇 ${b.service_name || "Услуга"}\n` +
          `📆 ${date}, ${time}\n` +
          `💳 ${price}\n` +
          addrBlock(visitPlace(b, null)) +
          `\n` +
          `До встречи в Uspot! 💜`,
          [[
            { text: "📅 Перенести", callback_data: `reschedule_${b.id}` },
            { text: "❌ Отменить",  callback_data: `client_cancel_${b.id}` },
          ]],
          { booking_id: b.id, kind: "confirm" }
        );
      }
    }

    // Shareholders summary
    const shIds = await getShareholderIds("notify_bookings");
    for (const id of shIds) {
      await send(id,
        `📊 [Uspot] ${b.reschedule_of ? "Перенос записи" : "Новая запись"}\n` +
        `${b.client_name || "Клиент"} → ${masterName}\n` +
        `${b.service_name || "Услуга"} · ${price}\n` +
        `${date}, ${time}`
      );
    }

    // Push ALL new bookings to GCal: pending → grey "tentative", confirmed → green
    if (masterTgId) {
      pushToGcal(b, masterTgId, masterName, b.status === "pending").catch(e =>
        console.error("GCal push (new booking):", e.message)
      );
    }
    /* То же событие — в календарь салона. Отдельно от мастерского: у
       мастеров салона Telegram чаще всего нет, и без этого календарь
       салона не получал бы вообще ничего. */
    pushSalonGcal(b, masterName, b.status === "pending").catch(e =>
      console.error("GCal салона (новая запись):", e.message)
    );
    // То же событие — в календарь клиента, если он подключал свой
    pushClientGcal(b, masterName, b.status === "pending").catch(e =>
      console.error("GCal клиента (новая запись):", e.message)
    );
  })
  .subscribe(rtStatus("new bookings", subNewBookings, gen));
};
subNewBookings();

// ════════════════════════════════════════════════════════════
// SUPABASE REALTIME — Booking updates (UPDATE)
// ════════════════════════════════════════════════════════════
let chBookingUpdates = null;
const subBookingUpdates = () => {
  const gen = (rtGeneration["booking updates"] = (rtGeneration["booking updates"] || 0) + 1);
  rtResubBusy["booking updates"] = true;
  if (chBookingUpdates) { try { db.removeChannel(chBookingUpdates); } catch (e) {} }
  chBookingUpdates = db.channel("uspot-booking-updates")
  .on("postgres_changes", {
    event: "UPDATE",
    schema: "public",
    table: "bookings",
  }, async (payload) => {
    const b   = payload.new;
    const old = payload.old || {};
    /* Postgres по умолчанию кладёт в поток репликации только ключ старой
       строки, поэтому old.status бывает пустым. Раньше на этом молча
       умирала ветка подтверждения. Теперь отличаем «статус был другим»
       от «мы не знаем, каким он был». */
    const oldKnown  = Object.keys(old).length > 1;
    const oldStatus = oldKnown ? old.status : undefined;
    if (!oldKnown) console.warn(`⚠️  Realtime: старая строка не пришла (REPLICA IDENTITY не FULL) — применяю патч v15`);

    // ── Салон переназначил запись на другого мастера ──────────────
    // Отдельная ветка: статус при этом не меняется, поэтому проверку
    // ниже она бы не прошла. Клиенту сообщаем честно, кто его примет.
    if (b.master_id && old.master_id && b.master_id !== old.master_id) {
      // Ветка идёт до общего отсева повторов, поэтому нужен свой ключ
      if (!rtFirstTime(`reassign:${b.id}:${b.master_id}`)) return;
      console.log(`🔀 Booking ${b.id}: мастер ${old.master_id} → ${b.master_id}`);
      try {
        const [{ data: newM }, { data: oldM }] = await Promise.all([
          db.from("masters").select("name, telegram_user_id, salon_id").eq("id", b.master_id).single(),
          db.from("masters").select("name, telegram_user_id").eq("id", old.master_id).single(),
        ]);
        const d = dateRu(b.booked_date), t = timeShort(b.booked_time);

        if (b.client_telegram_id) {
          await sendWithKeyboard(b.client_telegram_id,
            `🔀 <b>Вашу запись передали другому мастеру</b>\n\n` +
            `Было: ${oldM?.name || "мастер"}\n` +
            `Стало: <b>${newM?.name || "мастер"}</b>\n\n` +
            `💇 ${b.service_name || "Услуга"}\n` +
            `📆 ${d}, ${t} — время прежнее\n` +
            `💳 ${priceTag(b)}\n\n` +
            `Если так не подходит — выберите другое время, мы всё сохраним.`,
            [[
              { text: "✅ Подходит",           callback_data: `keep_${b.id}` },
              { text: "📅 Другое время",       callback_data: `reschedule_${b.id}` },
            ]],
            { booking_id: b.id, kind: "reassign" }
          );
        }
        if (newM?.telegram_user_id) {
          await send(newM.telegram_user_id,
            `📅 <b>Вам передали запись</b>\n\n` +
            `👤 ${b.client_name || "Клиент"}\n💇 ${b.service_name || "Услуга"}\n📆 ${d}, ${t}`,
            [], { booking_id: b.id, kind: "reassign_new_master", audience: "master" });
        }
        if (oldM?.telegram_user_id) {
          await send(oldM.telegram_user_id,
            `↪️ <b>Запись передана другому мастеру</b>\n\n` +
            `👤 ${b.client_name || "Клиент"}\n📆 ${d}, ${t}\n\nОна больше не в вашем расписании.`,
            [], { booking_id: b.id, kind: "reassign_old_master", audience: "master" });
        }
        // Календарь: убираем у прежнего мастера, заводим у нового
        await deleteFromGcal(b.id).catch(() => {});
        await deleteFromGcal(b.id, "salon").catch(() => {});
        await db.from("bookings").update({ gcal_event_id: null, gcal_calendar_id: null }).eq("id", b.id);
        if (newM?.telegram_user_id) {
          pushToGcal({ ...b, gcal_event_id: null }, newM.telegram_user_id, newM.name || "Мастер",
                     b.status === "pending").catch(e => console.error("GCal reassign:", e.message));
        }
        // В календаре салона событие тоже пересоздаём: в нём сменился мастер
        // b уже обновлён: b.master_id — новый мастер
        pushSalonGcal({ ...b, salon_gcal_event_id: null }, newM?.name || "Мастер", b.status === "pending")
          .catch(e => console.error("GCal салона (передача):", e.message));
        // У клиента событие не удаляем, а переписываем: время то же, мастер другой
        updateClientGcal(b, newM?.name || "Мастер", b.status === "pending")
          .catch(e => console.error("GCal клиента (передача):", e.message));
      } catch (e) {
        console.error("Ошибка переназначения:", e.message);
      }
    }

    if (oldKnown && b.status === oldStatus) return;
    if (!rtFirstTime(`upd:${b.id}:${b.status}`)) return;
    console.log(`🔄 Booking ${b.id}: ${oldStatus ?? "?"} → ${b.status}`);

    const date  = dateRu(b.booked_date);
    const time  = timeShort(b.booked_time);
    const price = priceTag(b);

    let masterName = b.master_name || "Мастер";
    let masterTgId = null;
    if (b.master_id) {
      const { data: m } = await db.from("masters")
        .select("name, telegram_user_id").eq("id", b.master_id).single();
      if (m) { masterName = m.name || masterName; masterTgId = m.telegram_user_id; }
    }

    /* Подтверждение гасит все карточки «Подтвердить / Другое время» — у
       мастера, директора и администраторов. Раньше, подтвердив запись в
       приложении, мастер оставлял в Telegram живую карточку, а директор
       салона — свою. Текст и кнопка те же, что ставит нажатие в боте,
       поэтому неважно, кто из двух успеет первым. */
    if (b.status === "confirmed" && oldStatus !== "confirmed") {
      closeMasterCard(b.id, "✅ <b>Запись подтверждена</b>", {
        tail: "Клиент получит уведомление. Ждём его в Uspot! 💜",
        keyboard: [[{ text: "📅 Открыть кабинет мастера", web_app: { url: MINI_APP_URL + "?startapp=master" } }]],
      }).catch(() => {});
    }

    // pending → confirmed
    /* Отметка — единственный источник правды о том, сказали ли клиенту.
       Перенос по предложению мастера отправляет своё сообщение и ставит
       отметку сам, поэтому обычное «мастер подтвердил» сюда не приходит. */
    if (b.status === "confirmed" && !b.client_confirm_notified_at &&
        (oldStatus === "pending" || !oldKnown)) {
      // Захват до отправки: если сверка успела раньше — молчим
      if (b.client_telegram_id && await claimOnce(b.id, "client_confirm_notified_at")) {
        const res = await sendConfirmationToClient(b, masterName);
        if (!res.msg) console.error(`Подтверждение клиенту по записи ${b.id} не доставлено:`, res.error);
        /* Номер спрашиваем здесь, а не при создании записи: сразу после
           отправки человек ждёт ответа мастера, и просьба о телефоне в тот
           же миг читается как лишнее уведомление. Пауза — чтобы это была
           отдельная мысль, а не часть очереди сообщений. */
        if (res.msg) setTimeout(() => { askPhoneOnce(b.client_telegram_id).catch(() => {}); }, 15000);
        // Серое «ожидает» в календаре клиента становится зелёным подтверждённым
        updateClientGcal(b, masterName, false).catch(e =>
          console.error("GCal клиента (подтверждение):", e.message)
        );
      }
      // Update GCal event from tentative (grey) → confirmed (green)
      // If event already exists from when booking was pending, update it.
      // If it doesn't exist yet (master confirmed immediately), create it.
      if (masterTgId) {
        confirmGcalEvent(b.id, masterTgId).catch(async (e) => {
          console.error("GCal confirm update failed, trying insert:", e.message);
          // Fallback: insert if no event_id yet
          pushToGcal(b, masterTgId, masterName, false).catch(e2 =>
            console.error("GCal push (confirm fallback):", e2.message)
          );
        });
      }
      confirmSalonGcal(b.id, b.master_id, masterName).catch(() =>
        pushSalonGcal({ ...b, salon_gcal_event_id: null }, masterName, false).catch(e =>
          console.error("GCal салона (подтверждение):", e.message)));
    }

    // → declined (master can't make it)
    else if (b.status === "declined" && oldStatus !== "declined") {
      if (b.client_telegram_id) {
        await sendWithKeyboard(b.client_telegram_id,
          `😔 К сожалению, у мастера произошла накладка и он не может принять вас в это время.\n\n` +
          `💇 ${b.service_name || "Услуга"}\n` +
          `📆 ${date}, ${time}\n\n` +
          `Выберите другое удобное время 👇`,
          [[{ text: "📅 Выбрать новое время", web_app: { url: `${MINI_APP_URL}?startapp=m${b.master_id}` } }]],
          { booking_id: b.id, kind: "declined" }
        );
      }
      // Remove from GCal if exists
      closeMasterCard(b.id, "⏰ <b>Вы отклонили запись</b>").catch(() => {});
      deleteFromGcal(b.id).catch(() => {});
      deleteFromGcal(b.id, "salon").catch(() => {});
      deleteClientGcal(b.id).catch(() => {});
    }

    // → cancelled
    else if (b.status === "cancelled" && oldStatus !== "cancelled") {
      const reason = b.cancel_reason || "";

      if (reason.startsWith("client:") || reason === "client_reschedule" || reason === "client") {
        // Нужна и ниже, при гашении карточки, поэтому объявлена здесь
        const isReschedule = reason === "client_reschedule";
        /* Client cancelled — notify master. Тем же людям, что получают карточку
           записи: у мастера салона Telegram обычно нет, и об отмене узнавал
           бы только он — то есть никто. */
        const reasonText = reason === "client_reschedule"
          ? "Клиент переносит запись на другое время"
          : reason === "client"
          ? "Причина не указана"
          : reason.slice(7);
        for (const id of await confirmersFor(b)) {
          await send(id,
            (isReschedule ? `📅 <b>Перенос записи</b>` : `❌ <b>Отмена от клиента</b>`) + `\n\n` +
            `👤 ${b.client_name || "Клиент"}\n` +
            `💇 ${b.service_name || "Услуга"}\n` +
            `📆 ${date}, ${time}\n` +
            `💳 ${price}\n` +
            (b.salon_id ? `👩‍🎨 ${masterName}\n` : "") +
            (reasonText === "Причина не указана" ? `💬 Причина не указана` : `💬 Причина: ${reasonText}`) +
            (isReschedule ? `\n\nОжидайте новую запись от клиента.` : `\n\nОкно снова свободно — его ещё можно продать.`),
            /* Самое ценное в этом сообщении — не факт отмены, а то, что
               окно освободилось и его ещё можно занять. Экран «Продвижение»
               соберёт сторис за один тап. При переносе кнопки нет: клиент
               вернётся сам, и звать на это окно других незачем. */
            isReschedule ? [] : [[{ text: "📣 Рассказать про окно",
              web_app: { url: `${MINI_APP_URL}?startapp=story` } }]],
            { booking_id: b.id, kind: "cancel_by_client", audience: "master" }
          );
        }
        closeMasterCard(b.id, isReschedule
          ? "📅 <b>Клиент переносит запись</b>"
          : "❌ <b>Запись отменена клиентом</b>").catch(() => {});
        deleteFromGcal(b.id).catch(() => {});
        deleteFromGcal(b.id, "salon").catch(() => {});
        deleteClientGcal(b.id).catch(() => {});
      } else if (reason.startsWith("master:") || reason === "force_majeure") {
        /* Отмену через удаление события в календаре клиенту сообщает сама
           синхронизация — она и есть действующее лицо. Если написать ещё и
           отсюда, человек получит два одинаковых сообщения подряд: ровно
           это и было 2 сентября. У каждого сообщения один хозяин. */
        const fromCalendar = reason === "master:gcal_delete";
        // Master cancelled — notify client to rebook
        if (b.client_telegram_id && !fromCalendar) {
          await sendWithKeyboard(b.client_telegram_id,
            `❌ <b>Запись отменена мастером</b>\n\n` +
            `💇 ${b.service_name || "Услуга"}\n` +
            `📆 ${date}, ${time}\n\n` +
            `Выберите другую дату — записаться снова очень просто! 💜`,
            [[{ text: "📅 Записаться снова", web_app: { url: `${MINI_APP_URL}?startapp=m${b.master_id}` } }]],
            { booking_id: b.id, kind: "cancel_by_master" }
          );
        }
        closeMasterCard(b.id, "❌ <b>Запись отменена</b>").catch(() => {});
        deleteFromGcal(b.id).catch(() => {});
        deleteFromGcal(b.id, "salon").catch(() => {});
        deleteClientGcal(b.id).catch(() => {});
      }
    }

    // → completed
    else if (b.status === "completed" && oldStatus !== "completed") {
      console.log("✅ Booking completed:", b.id);
      // Review request is handled by the hourly cron (3-4h window after booking)
    }
  })
  .subscribe(rtStatus("booking updates", subBookingUpdates, gen));
};
subBookingUpdates();

// Watchdog: a silently dropped socket does not always fire the status callback,
// so re-check both channels every 2 min and force a resubscribe if not joined.
setInterval(() => {
  const checks = [
    ["new bookings",    chNewBookings,     subNewBookings],
    ["booking updates", chBookingUpdates,  subBookingUpdates],
  ];
  for (const [label, ch, resub] of checks) {
    const state = ch?.state;
    // "joining" — нормальное промежуточное состояние; вмешиваться в него
    // значило заводить второй канал поверх ещё живого
    if (state === "joined" || state === "joining") continue;
    if (rtResubBusy[label]) continue;
    console.warn(`🩺 Realtime watchdog: ${label} state="${state}" — resubscribing`);
    resub();
  }
}, 2 * 60 * 1000);

// ════════════════════════════════════════════════════════════
// CALLBACK QUERIES — master confirm/suggest, client cancel
// ════════════════════════════════════════════════════════════
// In-memory: clients awaiting free-text cancel reason
const pendingCancelText = new Map();

const CANCEL_REASONS = {
  "1": "Нет времени",
  "2": "Изменились планы",
  "3": "Нашла другого мастера",
  "4": "Не устраивает цена",
};

bot.on("callback_query", async (query) => {
  const data   = query.data || "";
  const chatId = String(query.message?.chat?.id || query.from.id);
  const msgId  = query.message?.message_id;

  // Master: ✅ Подтвердить
  if (data.startsWith("confirm_")) {
    const bookingId = data.slice(8);
    try {
      const { data: cb } = await db.from("bookings")
        .select("client_name, service_name, booked_date, booked_time, total_price, status, cancel_reason")
        .eq("id", bookingId).single();
      if (!cb) {
        await bot.answerCallbackQuery(query.id, { text: "Запись не найдена" });
        return;
      }
      /* Запись могли отменить, пока карточка висела в чате. Подтверждать
         её нельзя: клиент уже получил отмену и не придёт. Кнопки снимаем,
         чтобы карточка не приглашала нажать ещё раз. */
      if (cb.status === "cancelled" || cb.status === "declined") {
        const expired = cb.cancel_reason === "expired";
        const who = String(cb.cancel_reason || "").startsWith("client") ? "клиентом" : "мастером";
        await bot.answerCallbackQuery(query.id, { text: expired ? "Запись уже сгорела" : "Запись уже отменена" });
        await bot.editMessageText(expired
          ? `⌛ <b>Запись сгорела</b>\n\n` + bookingCard(cb) +
            `\n\nВремя визита наступило, а подтверждения не было. Клиенту мы уже написали.`
          : `❌ <b>Запись отменена ${who}</b>\n\n` + bookingCard(cb) + `\n\nПодтверждать нечего.`,
          { chat_id: chatId, message_id: msgId, parse_mode: "HTML" }).catch(() => {});
        return;
      }
      if (cb.status === "confirmed") {
        await bot.answerCallbackQuery(query.id, { text: "Уже подтверждена" });
        return;
      }
      /* Время визита наступило — подтверждение опоздало. Раньше кнопка
         срабатывала и через три дня: клиенту уходило «Мастер подтвердил,
         ждём вас» о визите, который давно прошёл. Запись закроет сверка
         неподтверждённых, и клиенту напишет она. */
      const tooLate = () => bot.editMessageText(
        `⌛ <b>Подтверждать поздно</b>\n\n` + bookingCard(cb) +
        `\n\nВремя визита уже наступило. Запись закроется как неподтверждённая — клиенту мы напишем сами.`,
        { chat_id: chatId, message_id: msgId, parse_mode: "HTML" }).catch(() => {});
      if (minutesUntil(cb.booked_date, cb.booked_time) <= 0) {
        await bot.answerCallbackQuery(query.id, { text: "Время визита уже наступило" });
        await tooLate();
        return;
      }
      // Условие в самом запросе: если запись успели закрыть, обновление никого не заденет
      const { data: upd, error: ue } = await db.from("bookings")
        .update({ status: "confirmed" }).eq("id", bookingId).eq("status", "pending").select("id");
      if (ue) {
        if (/booking_start_passed/.test(ue.message || "")) {
          await bot.answerCallbackQuery(query.id, { text: "Время визита уже наступило" });
          await tooLate();
          return;
        }
        throw new Error(ue.message);
      }
      if (!upd?.length) {
        await bot.answerCallbackQuery(query.id, { text: "Запись уже не ждёт подтверждения" });
        return;
      }
      await bot.answerCallbackQuery(query.id, { text: "✅ Запись подтверждена!" });
      await bot.editMessageText(
        `✅ <b>Запись подтверждена</b>\n\n` + (cb ? bookingCard(cb) + `\n\n` : "") +
        `Клиент получит уведомление. Ждём его в Uspot! 💜`,
        { chat_id: chatId, message_id: msgId, parse_mode: "HTML",
          reply_markup: { inline_keyboard: [[{ text: "📅 Открыть кабинет мастера", web_app: { url: MINI_APP_URL + "?startapp=master" } }]] } }
      ).catch(() => {});
    } catch (e) {
      await bot.answerCallbackQuery(query.id, { text: "⚠️ Ошибка, попробуйте ещё раз" });
      console.error("[Callback] confirm error:", e.message);
    }
    return;
  }

  // Master: ⏰ Предложить другое время
  /* Мастер предлагает клиенту другое время.
     Раньше эта кнопка просто отклоняла запись и клиент оставался ни с чем.
     Теперь бот показывает мастеру его же свободные окна, мастер выбирает
     одно, и клиент получает конкретное предложение с выбором. */
  if (data.startsWith("suggest_")) {
    const bookingId = data.slice(8);
    try {
      const { data: bk } = await db.from("bookings")
        .select("master_id, duration_min, service_name, client_name, booked_date, booked_time, status, cancel_reason")
        .eq("id", bookingId).single();
      if (!bk) { await bot.answerCallbackQuery(query.id, { text: "Запись не найдена" }); return; }
      if (bk.status === "cancelled" || bk.status === "declined") {
        await bot.answerCallbackQuery(query.id,
          { text: bk.cancel_reason === "expired" ? "Запись уже сгорела" : "Запись уже отменена" });
        return;
      }
      // Предлагать другое время по записи, чьё время уже наступило, бессмысленно
      if (bk.status === "pending" && minutesUntil(bk.booked_date, bk.booked_time) <= 0) {
        await bot.answerCallbackQuery(query.id, { text: "Время визита уже наступило" });
        return;
      }
      const slots = await freeSlotsFor(bk.master_id, +bk.duration_min || 60, 6, 14, bookingId, 2);
      await bot.answerCallbackQuery(query.id);
      if (!slots.length) {
        await send(chatId,
          `⏰ <b>Свободных окон нет</b>\n\nНа ближайшие две недели в вашем расписании нет места ` +
          `под эту услугу. Освободите время в расписании или отклоните запись.`);
        return;
      }
      const rows = slots.map((x) => ([{
        text: `${dateRu(x.date)}, ${x.time}`,
        callback_data: `sprop_${bookingId}_${x.date}_${x.time.replace(":", "")}`,
      }]));
      await send(chatId,
        `⏰ <b>Предложить другое время</b>\n\n` +
        `👤 ${bk.client_name || "Клиент"}\n` +
        `💇 ${bk.service_name || "Услуга"}\n` +
        `Просили: ${dateRu(bk.booked_date)}, ${timeShort(bk.booked_time)}\n\n` +
        `Выберите, что предложить взамен — клиент подтвердит или выберет сам:`,
        rows);
      return;
    } catch (e) {
      await bot.answerCallbackQuery(query.id, { text: "⚠️ Ошибка" });
      console.error("[Callback] suggest error:", e.message);
      return;
    }
  }


  /* Мастер выбрал время → предложение уходит клиенту.
     Запись остаётся в статусе «ожидает»: пока клиент не согласился,
     ничего не меняем — иначе он придёт к отменённому времени. */
  if (data.startsWith("sprop_")) {
    const rest = data.slice(6);
    const bookingId = rest.slice(0, 36);
    const iso  = rest.slice(37, 47);
    const hm   = rest.slice(48);
    const time = `${hm.slice(0, 2)}:${hm.slice(2)}`;
    try {
      const { data: bk } = await db.from("bookings")
        .select("client_telegram_id, service_name, booked_date, booked_time, master_id, total_price, status, address, address_lat, address_lng")
        .eq("id", bookingId).single();
      if (!bk) { await bot.answerCallbackQuery(query.id, { text: "Запись не найдена" }); return; }
      /* Список окон мог пролежать в чате долго: за это время запись
         подтвердили, отменили или она сгорела. Предложение по ней ушло бы
         клиенту как живое. */
      if (bk.status !== "pending") {
        await bot.answerCallbackQuery(query.id, { text: "Запись уже не ждёт ответа" });
        return;
      }
      // Двойное нажатие той же кнопки не должно слать клиенту два предложения
      if (!rtFirstTime(`sprop:${bookingId}:${iso}:${hm}`)) {
        await bot.answerCallbackQuery(query.id, { text: "Уже предложено" });
        return;
      }
      await db.from("bookings")
        .update({ proposed_date: iso, proposed_time: time + ":00" }).eq("id", bookingId);
      await bot.answerCallbackQuery(query.id, { text: "Предложение отправлено" });
      await bot.editMessageText(
        `⏰ <b>Предложено другое время</b>\n\n` +
        `👤 ${bk.client_name || "Клиент"}\n` +
        `💇 ${bk.service_name || "Услуга"}\n` +
        `📅 Просили: ${dateRu(bk.booked_date)}, ${timeShort(bk.booked_time)}\n` +
        `📅 Предложено: <b>${dateRu(iso)}, ${time}</b>\n\n` +
        `Ждём ответа клиента — сообщим сразу.`,
        { chat_id: chatId, message_id: msgId, parse_mode: "HTML" }).catch(() => {});

      if (bk.client_telegram_id) {
        const mFull = await getMasterFull(bk.master_id);
        await sendWithKeyboard(bk.client_telegram_id,
          `⏰ <b>Мастер просит перенести запись</b>\n\n` +
          `👩‍🎨 ${mFull?.name || "Мастер"}\n` +
          `💇 ${bk.service_name || "Услуга"}\n` +
          `📅 Вы просили: ${dateRu(bk.booked_date)}, ${timeShort(bk.booked_time)}\n` +
          `📅 Мастер предлагает: <b>${dateRu(iso)}, ${time}</b>\n` +
          addrBlock(visitPlace(bk, mFull)) +
          `\nПодходит новое время?`,
          [[{ text: "✅ Подтвердить", callback_data: `sok_${bookingId}_${iso}_${hm}` }],
           [{ text: "📅 Выбрать другое время", callback_data: `reschedule_${bookingId}` }]],
          { booking_id: bookingId, kind: "proposal" });
      }
    } catch (e) {
      await bot.answerCallbackQuery(query.id, { text: "⚠️ Ошибка" });
      console.error("[Callback] sprop error:", e.message);
    }
    return;
  }

  /* Клиент согласился на предложенное время.
     Слот перепроверяем: пока человек думал, мастер мог занять его другой
     записью — тогда честно говорим и предлагаем выбрать самому. */
  if (data.startsWith("sok_")) {
    const rest = data.slice(4);
    const bookingId = rest.slice(0, 36);
    const iso  = rest.slice(37, 47);
    const hm   = rest.slice(48);
    const time = `${hm.slice(0, 2)}:${hm.slice(2)}`;
    try {
      const { data: bk } = await db.from("bookings").select("*").eq("id", bookingId).single();
      if (!bk) { await bot.answerCallbackQuery(query.id, { text: "Запись не найдена" }); return; }
      if (bk.status === "cancelled" || bk.status === "declined") {
        const expired = bk.cancel_reason === "expired";
        await bot.answerCallbackQuery(query.id, { text: expired ? "Запись уже закрыта" : "Запись уже отменена" });
        await send(chatId, expired
          ? `Эта запись уже закрыта: время визита прошло. Выберите новое время в приложении.`
          : `Эта запись уже отменена. Выберите новое время в приложении.`);
        return;
      }
      /* Второе нажатие «Подтвердить»: запись уже стоит на этом времени.
         Без проверки перенос выполнился бы ещё раз и оба — клиент и мастер —
         получили бы по второму сообщению об одном и том же. */
      if (bk.booked_date === iso && String(bk.booked_time).slice(0, 5) === time
          && bk.status === "confirmed") {
        await bot.answerCallbackQuery(query.id, { text: "Уже перенесено" });
        return;
      }
      const free = await freeSlotsFor(bk.master_id, +bk.duration_min || 60, 200, 21, bookingId);
      if (!free.some((x) => x.date === iso && x.time === time)) {
        await bot.answerCallbackQuery(query.id, { text: "Это время уже занято" });
        await sendWithKeyboard(chatId,
          `😔 <b>Это время только что заняли</b>\n\nВыберите, пожалуйста, другое — свободные окна видно в приложении.`,
          [[{ text: "📅 Выбрать время", callback_data: `reschedule_${bookingId}` }]]);
        return;
      }
      const mFull = await getMasterFull(bk.master_id);
      await db.from("bookings").update({
        booked_date: iso, booked_time: time + ":00", status: "confirmed",
        proposed_date: null, proposed_time: null,
        // Своё сообщение уже отправим ниже — обычное «мастер подтвердил» не нужно
        client_confirm_notified_at: new Date().toISOString(),
      }).eq("id", bookingId);
      await bot.answerCallbackQuery(query.id, { text: "Перенесено!" });

      await sendWithKeyboard(chatId,
        `✅ <b>Запись перенесена</b>\n\n` +
        `👩‍🎨 ${mFull?.name || "Мастер"}\n` +
        `💇 ${bk.service_name || "Услуга"}\n` +
        `📆 <b>${dateRu(iso)}, ${time}</b>\n` +
        (bk.total_price ? `💳 ${priceTag(bk)}\n` : "") +
        addrBlock(visitPlace(bk, mFull)) +
        `\nЖдём вас! 💜`,
        [[{ text: "📅 Перенести", callback_data: `reschedule_${bookingId}` },
          { text: "❌ Отменить",  callback_data: `client_cancel_${bookingId}` }]],
        // Для проверки доставки это и есть подтверждение: запись стала confirmed
        { booking_id: bookingId, kind: "confirm" });

      if (mFull?.telegram_user_id) {
        await send(mFull.telegram_user_id,
          `✅ <b>Клиент согласился на перенос</b>\n\n` +
          `👤 ${bk.client_name || "Клиент"}\n` +
          `💇 ${bk.service_name || "Услуга"}\n` +
          `📅 Было: ${dateRu(bk.booked_date)}, ${timeShort(bk.booked_time)}\n` +
          `📅 Стало: <b>${dateRu(iso)}, ${time}</b>`,
          [], { booking_id: bookingId, kind: "proposal_accepted", audience: "master" });
      }

      // Календари: у мастера событие пересоздаём, у клиента переписываем
      const moved = { ...bk, booked_date: iso, booked_time: time + ":00", status: "confirmed" };
      deleteFromGcal(bookingId)
        .then(() => db.from("bookings").update({ gcal_event_id: null, gcal_calendar_id: null }).eq("id", bookingId))
        .then(() => mFull?.telegram_user_id &&
          pushToGcal({ ...moved, gcal_event_id: null }, mFull.telegram_user_id, mFull.name || "Мастер", false))
        .catch((e) => console.error("GCal перенос (мастер):", e.message));
      deleteFromGcal(bookingId, "salon")
        .then(() => pushSalonGcal({ ...moved, salon_gcal_event_id: null }, mFull?.name || "Мастер", false))
        .catch((e) => console.error("GCal перенос (салон):", e.message));
      updateClientGcal(moved, mFull?.name || "Мастер", false)
        .catch((e) => console.error("GCal перенос (клиент):", e.message));
      console.log(`📅 Перенос подтверждён клиентом: ${bookingId} → ${iso} ${time}`);
    } catch (e) {
      await bot.answerCallbackQuery(query.id, { text: "⚠️ Ошибка" });
      console.error("[Callback] sok error:", e.message);
    }
    return;
  }

  // Client: Reschedule (from bot button)
  if (data.startsWith("keep_")) {
    const id = data.replace("keep_", "");
    await bot.answerCallbackQuery(query.id, { text: "Отлично, ждём вас!" });
    await send(chatId, `✅ Спасибо! Запись сохранена, мастер вас ждёт.`);
    console.log(`👍 Клиент подтвердил замену мастера, booking ${id}`);
    return;
  }

  if (data.startsWith("reschedule_")) {
    const bookingId = data.slice(11);
    const late = await tooLateToChange(bookingId, "переносить");
    if (late) {
      await bot.answerCallbackQuery(query.id, { text: "Слишком близко к началу" });
      await sendWithKeyboard(chatId, late, forceMajeureKb(bookingId));
      return;
    }
    const { data: bk } = await db.from("bookings").select("master_id").eq("id", bookingId).single();
    await bot.answerCallbackQuery(query.id);
    // Send web_app link with startapp=reschedule_bookingId_masterId
    await send(chatId,
      `📅 <b>Перенос записи</b>\n\nНажмите кнопку ниже, чтобы выбрать новое время:`,
      [[{ text: "📅 Выбрать новое время", web_app: { url: `${MINI_APP_URL}?startapp=reschedule_${bookingId}_${bk?.master_id||""}` } }]]
    );
    return;
  }

  // Client: ❌ Отменить → show reason options
  if (data.startsWith("client_cancel_")) {
    const bookingId = data.slice(14);
    const late = await tooLateToChange(bookingId, "отменить");
    if (late) {
      await bot.answerCallbackQuery(query.id, { text: "Слишком близко к началу" });
      await sendWithKeyboard(chatId, late, forceMajeureKb(bookingId));
      return;
    }
    await bot.answerCallbackQuery(query.id);
    await sendWithKeyboard(chatId,
      `❌ <b>Отмена записи</b>\n\nУкажите причину — мастер её увидит:`,
      [
        [{ text: "⏱ Нет времени",           callback_data: `cr_${bookingId}_1` }],
        [{ text: "📅 Изменились планы",       callback_data: `cr_${bookingId}_2` }],
        [{ text: "💅 Нашла другого мастера",  callback_data: `cr_${bookingId}_3` }],
        [{ text: "💰 Не устраивает цена",     callback_data: `cr_${bookingId}_4` }],
        [{ text: "✏️ Написать своё",          callback_data: `cr_text_${bookingId}` }],
      ]
    );
    return;
  }

  // Client: selected cancel reason
  if (data.startsWith("cr_")) {
    const rest = data.slice(3);
    if (rest.startsWith("text_")) {
      const bookingId = rest.slice(5);
      pendingCancelText.set(chatId, { bookingId });
      await bot.answerCallbackQuery(query.id);
      await send(chatId, `✏️ Напишите причину отмены — мастер её увидит:`);
      return;
    }
    const underIdx   = rest.lastIndexOf("_");
    const bookingId  = rest.slice(0, underIdx);
    const reasonCode = rest.slice(underIdx + 1);
    const reasonText = CANCEL_REASONS[reasonCode] || reasonCode;
    try {
      const { data: bkInfo } = await db.from("bookings").select("master_id").eq("id", bookingId).single();
      await db.from("bookings")
        .update({ status: "cancelled", cancel_reason: `client:${reasonText}` })
        .eq("id", bookingId);
      await bot.answerCallbackQuery(query.id, { text: "✅ Запись отменена" });
      await send(chatId,
        `✅ <b>Запись отменена</b>\n\nПричина: <i>${reasonText}</i>\n\nНадеемся увидеть вас снова в Uspot! 💜`,
        bkInfo?.master_id
          ? [[{ text: "📅 Записаться снова", web_app: { url: `${MINI_APP_URL}?startapp=m${bkInfo.master_id}` } }]]
          : [],
        { booking_id: bookingId, kind: "cancel_ack" }
      );
    } catch (e) {
      await bot.answerCallbackQuery(query.id, { text: "⚠️ Ошибка" });
      console.error("[Callback] cancel reason error:", e.message);
    }
    return;
  }

  // GCal connect callback from inline button
  if (data.startsWith("gcal_connect_")) {
    const masterTgId = data.slice(13);
    await bot.answerCallbackQuery(query.id);
    const authUrl = getGcalAuthUrl(masterTgId);
    await send(chatId,
      `📅 <b>Подключение Google Календаря</b>\n\n` +
      `Нажмите кнопку ниже для авторизации. После этого все новые подтверждённые записи будут автоматически появляться в вашем <b>основном Google Календаре</b>.`,
      [[{ text: "🔗 Авторизоваться в Google", url: authUrl }]]
    );
    return;
  }
});

// Message handler: free-text cancel reasons
bot.on("message", async (msg) => {
  const chatId = String(msg.chat.id);

  // Клиент поделился номером кнопкой — сохраняем и убираем клавиатуру.
  // Берём только свой контакт: пересланный чужой не наш.
  if (msg.contact) {
    const c = msg.contact;
    if (String(c.user_id || "") !== chatId) {
      await bot.sendMessage(chatId, "Это чужой контакт — поделитесь, пожалуйста, своим номером.",
        { reply_markup: { remove_keyboard: true } });
      return;
    }
    const phone = String(c.phone_number || "").slice(0, 32);
    try {
      await db.from("clients").update({ phone }).eq("telegram_user_id", chatId);
      await bot.sendMessage(chatId,
        "Спасибо! Номер сохранён — позвоним только если что-то срочное по записи.",
        { reply_markup: { remove_keyboard: true } });
      console.log(`📞 Телефон сохранён для ${chatId}`);
    } catch (e) {
      console.error("phone save:", e.message);
      await bot.sendMessage(chatId, "Не получилось сохранить номер. Ничего страшного — попробуем позже.",
        { reply_markup: { remove_keyboard: true } });
    }
    return;
  }

  // Вежливый отказ на просьбу о номере — снимаем клавиатуру и больше не просим
  if (msg.text && msg.text.trim() === "Не сейчас") {
    try { await db.from("clients")
      .update({ phone_asked_at: new Date().toISOString() }).eq("telegram_user_id", chatId); } catch (e) {}
    await bot.sendMessage(chatId, "Хорошо, не будем спрашивать. Всё по записи придёт сюда.",
      { reply_markup: { remove_keyboard: true } });
    return;
  }

  if (!msg.text || msg.text.startsWith("/")) return;
  const pending = pendingCancelText.get(chatId);
  if (!pending) return;
  pendingCancelText.delete(chatId);
  const reasonText = msg.text.trim();
  try {
    const { data: bkInfo } = await db.from("bookings").select("master_id").eq("id", pending.bookingId).single();
    await db.from("bookings")
      .update({ status: "cancelled", cancel_reason: `client:${reasonText}` })
      .eq("id", pending.bookingId);
    await send(chatId,
      `✅ <b>Запись отменена</b>\n\nПричина: <i>${reasonText}</i>\n\nНадеемся увидеть вас снова в Uspot! 💜`,
      bkInfo?.master_id
        ? [[{ text: "📅 Записаться снова", web_app: { url: `${MINI_APP_URL}?startapp=m${bkInfo.master_id}` } }]]
        : [],
      { booking_id: pending.bookingId, kind: "cancel_ack" }
    );
  } catch (e) {
    console.error("[Message] cancel text error:", e.message);
    await send(chatId, "⚠️ Не удалось отменить запись. Напишите нам — поможем!");
  }
});

// ════════════════════════════════════════════════════════════
// SCHEDULED REMINDERS — hourly
// ════════════════════════════════════════════════════════════
const MINSK_OFFSET_MS = 3 * 60 * 60 * 1000;

const parseMinsKDt = (dateStr, timeStr) =>
  new Date(new Date(`${dateStr}T${timeStr}Z`).getTime() - MINSK_OFFSET_MS);

const minskDateStr = (offsetDays = 0) => {
  const minskNow = new Date(Date.now() + MINSK_OFFSET_MS + offsetDays * 86400000);
  return minskNow.toISOString().split("T")[0];
};

const sentReminders = new Set();

// Prune reminder keys older than 3 days (keys encode booking IDs, not dates,
// so we clear the whole set once a day — worst case one duplicate send per month).
setInterval(() => {
  sentReminders.clear();
  console.log("🧹 sentReminders cache cleared");
}, 24 * 60 * 60 * 1000);

const runReminders = async () => {
  console.log("⏰ Running reminder check…");
  const now = new Date();
  const todayStr     = minskDateStr(0);
  const tomorrowStr  = minskDateStr(1);
  const yesterdayStr = minskDateStr(-1);

  /* Связка указывается явно: у bookings две ссылки на masters — master_id
     и salon_id, и без уточнения PostgREST отказывается выполнять запрос
     (PGRST201). Раньше ошибку никто не смотрел, data приходила пустой, и
     все напоминания молча не отправлялись — месяцами. Ошибку теперь видно. */
  // 1h reminder
  const { data: todayBookings, error: e1h } = await db.from("bookings")
    .select("*, masters!bookings_master_id_fkey(name, location, lat, lng)")
    .eq("status", "confirmed").eq("booked_date", todayStr);
  if (e1h) console.error("⏰ Напоминание за час: запрос не выполнен —", e1h.message);

  for (const b of todayBookings || []) {
    if (!b.client_telegram_id) continue;
    /* Ключ памяти включает время визита: после переноса напоминание о новом
       времени должно уйти, даже если о прежнем уже уходило. Отметку в базе
       при переносе сбрасывает триггер (патч v26). */
    const key = `${b.id}_1h_${b.booked_date}_${b.booked_time}`;
    if (sentReminders.has(key) || b.reminded_1h_at) continue;
    const bookingUtc = parseMinsKDt(b.booked_date, b.booked_time || "00:00:00");
    const minsUntil  = (bookingUtc - now) / 60000;
    // Окно широкое: сверка идёт часто, а отметка в базе не даёт повторов.
    // Раньше окно было 10 минут при часовом тике — напоминание почти не уходило.
    if (minsUntil < 10 || minsUntil > 75) continue;
    // Захват только когда время действительно пришло: иначе пометили бы
    // все сегодняшние записи разом, и напоминание не ушло бы вообще
    if (!(await claimOnce(b.id, "reminded_1h_at"))) continue;
    const master = Array.isArray(b.masters) ? b.masters[0] : b.masters;
    const res = await sendEx(b.client_telegram_id,
      `🔔 <b>Через час ваша запись!</b>\n\n` +
      `💇 ${b.service_name || "Услуга"}\n` +
      `👩‍🎨 ${master?.name || "Мастер"}\n` +
      addrBlock(visitPlace(b, master)) +
      `\nВремя: <b>${timeShort(b.booked_time)}</b> — ждём вас! 💜`,
      [], { booking_id: b.id, kind: "remind_1h" }
    );
    reminderOutcome(res, b.id, "reminded_1h_at", "за час", key);
  }

  // 24h reminder
  const { data: tomorrowBookings, error: e24h } = await db.from("bookings")
    .select("*, masters!bookings_master_id_fkey(name, location, lat, lng)")
    .eq("status", "confirmed").eq("booked_date", tomorrowStr);
  if (e24h) console.error("⏰ Напоминание за сутки: запрос не выполнен —", e24h.message);

  for (const b of tomorrowBookings || []) {
    if (!b.client_telegram_id) continue;
    const key = `${b.id}_24h_${b.booked_date}_${b.booked_time}`;
    if (sentReminders.has(key) || b.reminded_24h_at) continue;
    const bookingUtc  = parseMinsKDt(b.booked_date, b.booked_time || "00:00:00");
    const hoursUntil  = (bookingUtc - now) / 3600000;
    if (hoursUntil < 12 || hoursUntil > 26) continue;
    if (b.created_at && (now - new Date(b.created_at)) / 3600000 < 4) continue;
    if (!(await claimOnce(b.id, "reminded_24h_at"))) continue;
    const master = Array.isArray(b.masters) ? b.masters[0] : b.masters;
    const res = await sendEx(b.client_telegram_id,
      `⏰ <b>Напоминание на завтра</b>\n\n` +
      `Завтра в <b>${timeShort(b.booked_time)}</b> у вас запись:\n` +
      `💇 ${b.service_name || "Услуга"}\n` +
      `👩‍🎨 ${master?.name || "Мастер"}\n` +
      addrBlock(visitPlace(b, master)) +
      (b.total_price ? `💳 ${priceTag(b)}\n` : "") +
      `\nДо встречи в Uspot! 💜`,
      [], { booking_id: b.id, kind: "remind_24h" }
    );
    reminderOutcome(res, b.id, "reminded_24h_at", "за сутки", key);
  }

  // ── Review request ──────────────────────────────────────────────
  // Send 3-4h after booking time, only if visit actually happened
  const { data: pastBookings, error: eRev } = await db.from("bookings")
    .select("*, masters!bookings_master_id_fkey(name)")
    .in("status", ["confirmed", "completed"])
    .not("client_name", "like", "🔒%")          // skip manual/block-time entries
    .in("booked_date", [todayStr, yesterdayStr]);
  if (eRev) console.error("⏰ Опрос после визита: запрос не выполнен —", eRev.message);

  /* Один опрос одному человеку за проход. У Aksana было три записи за
     день, и все три опроса пришли ей одной секундой подряд — три
     одинаковых сообщения в чате. Даже когда каждое по отдельности
     уместно, вместе они выглядят как поломка. Остальные уйдут
     следующими проходами, с интервалом в пять минут. */
  const askedThisRun = new Set();

  for (const b of pastBookings || []) {
    if (!b.client_telegram_id) continue;
    if (askedThisRun.has(String(b.client_telegram_id))) continue;
    const key = `${b.id}_review_${b.booked_date}_${b.booked_time}`;
    if (sentReminders.has(key)) continue;
    /* Отметка, проставленная ДО конца сеанса, недействительна: спросить
       «как всё прошло» до окончания визита нельзя, значит это след сбоя,
       а не настоящий опрос. Такая отметка не должна навсегда затыкать
       настоящий вопрос — именно так у клиента пропал опрос 4 сентября. */
    if (b.review_asked_at) {
      const askedMs = new Date(b.review_asked_at).getTime();
      const startMsChk = parseMinsKDt(b.booked_date, b.booked_time || "00:00:00").getTime();
      const endMsChk = startMsChk + (+b.duration_min || 60) * 60000;
      if (!Number.isFinite(askedMs) || askedMs >= endMsChk) continue;   // настоящая отметка
      console.warn(`⏰ Опрос: отметка у записи ${b.id} стоит раньше конца сеанса — считаю её недействительной`);
      await db.from("bookings").update({ review_asked_at: null }).eq("id", b.id);
      b.review_asked_at = null;
    }
    /* Когда спрашивать «как всё прошло».
       Раньше считали три часа от НАЧАЛА записи — для часового маникюра
       это два часа тишины после выхода из салона, а для окрашивания на
       два с половиной часа вопрос прилетал, пока человек ещё в кресле.
       Теперь точка отсчёта — конец сеанса:
         • мастер нажал «Завершить» → сеанс точно окончен, ждём 15 минут;
         • не нажал → считаем конец как начало плюс длительность услуги
           и ждём час, чтобы человек успел дойти до дома. */
    /* Осторожно с типами: parseMinsKDt отдаёт объект даты, и «дата + число»
       в JavaScript даёт СТРОКУ, а не время. Дальше вычитание даёт NaN, а
       любое сравнение с NaN ложно — окно перестаёт что-либо ограничивать
       и опрос уходит по каждой записи, включая будущую. Поэтому везде
       работаем числами через getTime(). */
    const startMs    = parseMinsKDt(b.booked_date, b.booked_time || "00:00:00").getTime();
    const endMs      = startMs + (+b.duration_min || 60) * 60000;
    const finishedAt = b.completed_at ? new Date(b.completed_at).getTime() : null;
    const nowMs      = now.getTime();
    const baseMs     = finishedAt || endMs;
    const minsSince  = (nowMs - baseMs) / 60000;
    const waitMin    = finishedAt ? 15 : 60;
    /* Пояс безопасности: если расчёт вдруг снова окажется нечислом,
       спрашивать «как всё прошло» до конца сеанса нельзя ни при каких
       условиях. Проверка не зависит от арифметики выше. */
    if (!Number.isFinite(minsSince)) {
      console.error(`⏰ Опрос: не удалось вычислить время для записи ${b.id} — пропускаю`);
      continue;
    }
    /* Пока мастер не нажал «Завершить», ориентируемся на расписание:
       до конца сеанса спрашивать нельзя. Но если кнопка нажата — сеанс
       окончен по факту, даже если управились раньше срока, и расписание
       больше не указ. Отметку в будущем или раньше начала считаем битой. */
    if (!finishedAt && nowMs < endMs) continue;
    if (finishedAt && (finishedAt > nowMs || finishedAt < startMs)) {
      console.warn(`⏰ Опрос: странная отметка завершения у записи ${b.id} — пропускаю`);
      continue;
    }
    // Верхняя граница — полтора суток: позже спрашивать уже неуместно
    if (minsSince < waitMin || minsSince > 36 * 60) continue;

    // Re-check fresh status — skip if booking was cancelled after the query ran
    const { data: fresh } = await db.from("bookings")
      .select("status").eq("id", b.id).single();
    if (!fresh || fresh.status === "cancelled" || fresh.status === "declined" || fresh.status === "pending") {
      console.log(`⏭️  Review skipped (status=${fresh?.status}): booking ${b.id}`);
      sentReminders.add(key); // don't retry
      continue;
    }

    const master = Array.isArray(b.masters) ? b.masters[0] : b.masters;
    const masterName = master?.name || b.master_name || null;

    /* Пишем в лог, на каком основании решили спросить. Если опрос снова
       уйдёт не вовремя, причина будет видна сразу, а не выводиться
       рассуждением по коду. */
    console.log(`⏰ Опрос по записи ${b.id}: визит ${b.booked_date} ${String(b.booked_time).slice(0,5)}, ` +
      `длительность ${+b.duration_min || 60} мин, конец ${new Date(endMs).toISOString()}, ` +
      `${finishedAt ? "завершено вручную " + new Date(finishedAt).toISOString() : "вручную не завершали"}, ` +
      `сейчас ${new Date(nowMs).toISOString()}, прошло ${minsSince.toFixed(1)} мин, порог ${waitMin}`);
    /* Опрос — отдельная цель, на которую человек даёт отдельное согласие.
       Отказался — молча не спрашиваем; отметку всё равно ставим, иначе
       цикл будет возвращаться к этой записи каждые пять минут. */
    const cons = await consentsOf(b.client_telegram_id);
    if (cons.survey.asked && !cons.survey.granted) {
      await claimOnce(b.id, "review_asked_at");
      await logSkip(b.id, "review", "no-consent");
      console.log(`⏰ Опрос по записи ${b.id} не отправлен: клиент отказался от опросов`);
      continue;
    }
    if (!(await claimOnce(b.id, "review_asked_at"))) continue;
    askedThisRun.add(String(b.client_telegram_id));
    const reviewStartapp = `review_${b.id}_${b.master_id}`;
    const reviewUrl = `${MINI_APP_URL}?startapp=${reviewStartapp}`;

    const res = await sendEx(b.client_telegram_id,
      `💜 <b>Как прошёл визит?</b>\n\n` +
      (masterName ? `Надеемся, сеанс у <b>${masterName}</b> понравился! ` : `Надеемся, всё понравилось! `) +
      `Оставьте короткий отзыв — это очень важно для вашего мастера 🙏`,
      [[{ text: "⭐ Оставить отзыв", web_app: { url: reviewUrl } }]],
      { booking_id: b.id, kind: "review" }
    );
    reminderOutcome(res, b.id, "review_asked_at",
      `опрос (${finishedAt ? "через 15 мин после «Завершить»" : "через час после конца сеанса"})`, key);
  }

  lastPass.reminders = new Date().toISOString();
  console.log("⏰ Reminder check done");
};

/* Итог отправки напоминания — честно. Раньше в лог писалось «reminder
   sent», даже если Telegram отказал. Теперь: доставлено — так и пишем;
   Telegram попросил повторить (429, 5xx) — снимаем отметку, следующий
   проход повторит, пока окно открыто; постоянный отказ (бот заблокирован,
   чата нет) — отметку оставляем, повтор бесполезен, а в журнале доставки
   остаётся ошибка: её увидит проверка и утренний отчёт. */
const lastPass = { reminders: null, pending: null, audit: null, report: null, retention: null, storyNudge: null };
const reminderOutcome = (res, bookingId, claimCol, label, key) => {
  if (res.msg) {
    sentReminders.add(key);
    console.log(`✉️  Доставлено ${label}: запись ${bookingId}`);
    return;
  }
  console.error(`❌ НЕ доставлено ${label}: запись ${bookingId} — ${res.error}`);
  if (res.retryable) releaseClaim(bookingId, claimCol).catch(() => {});
  else sentReminders.add(key);
};

runReminders();
/* Раз в пять минут, а не раз в час: окна отправки короткие, и часовой
   тик в них не попадал. Повторов не будет — каждое отправленное
   сообщение отмечается в базе. */
setInterval(runReminders, 5 * 60 * 1000);

// ════════════════════════════════════════════════════════════
// НЕПОДТВЕРЖДЁННЫЕ ЗАПИСИ — напоминания, сигнал фаундерам, сгорание
// ════════════════════════════════════════════════════════════
/* 14 сентября 2026: у Анны Ковальски запись висела «новой» через три дня
   после времени визита, и её можно было подтвердить. В базе нашлось
   девять таких записей: мастер не ответил, клиент не узнал, мы не узнали.
   Бот напоминал мастеру ровно один раз — карточкой при создании, а
   мастерам салона без Telegram не напоминал никогда.

   Теперь, пока запись ждёт ответа мастера:
     • мастеру и администраторам салона — напоминания: через 30 минут,
       через 2 часа, дальше раз в сутки; у самого визита чаще, но не чаще
       раза в 45 минут;
     • фаундерам — сигнал с контактами, если ответа нет 2 часа (раньше,
       если визит скоро; сразу, если напомнить некому);
     • клиенту — за 3 часа до визита честное «мастер пока не подтвердил,
       не выезжайте без подтверждения»;
     • наступило время визита — запись закрывается (cancelled / expired):
       клиенту извинение и кнопка выбора другого времени, карточки у
       мастера гаснут, фаундерам — отдельный сигнал.
   Ночью (22:00–08:00 по Минску) никого не будим: напоминания и сигнал
   «не подтверждает» ждут утра. Закрытие ночью всё равно происходит,
   сигнал о нём приходит фаундерам без звука.

   Если мастер предложил другое время (proposed_date), ход за клиентом:
   мастеру не напоминаем, фаундеров не дёргаем, а срок — предложенное
   время, если оно позже исходного.

   Защита от повторов — в базе: счётчик напоминаний сравнивается в самом
   запросе, отметки ставятся захватом, закрытие идёт условием
   status = 'pending'. Перезаливка бота ничего не повторит. */

// ── pw-rules:start — чистые функции, проверяются тестом без базы и Telegram
const PW = {
  NUDGE_FIRST_MIN:     30,        // первое напоминание мастеру
  NUDGE_SECOND_MIN:    90,        // второе — ещё через полтора часа (≈2 ч от создания)
  NUDGE_DAILY_MIN:     24 * 60,   // дальше — раз в сутки
  NUDGE_MIN_GAP_MIN:   45,        // у самого визита чаще, но не чаще раза в 45 минут
  FOUNDERS_MIN:        120,       // фаундерам — когда ответа нет 2 часа…
  FOUNDERS_FLOOR_MIN:  30,        // …или раньше, если визит скоро, но не раньше чем через 30 минут
  CLIENT_WARN_MIN:     180,       // клиенту — за 3 часа до визита…
  CLIENT_WARN_AGE_MIN: 30,        // …и не раньше, чем у мастера было полчаса на ответ
  LATE_CLIENT_MIN:     180,       // о сгоревшей записи клиенту — только если визит был не больше 3 ч назад
  LATE_FOUNDERS_MIN:   24 * 60,   // фаундерам и мастеру — не больше суток назад; давнее закрываем молча
  QUIET_FROM_H: 22, QUIET_TO_H: 8,
};

const pwSlotMs = (dateIso, timeStr) => {
  if (!dateIso) return NaN;
  const t = String(timeStr || "00:00").slice(0, 5);
  return new Date(`${dateIso}T${t}:00+03:00`).getTime();     // Минск круглый год UTC+3
};

// Срок ответа: время визита, а если мастер предложил время позже — оно
const pwDeadlineMs = (b) => {
  const orig = pwSlotMs(b.booked_date, b.booked_time);
  const prop = b.proposed_date ? pwSlotMs(b.proposed_date, b.proposed_time) : NaN;
  return Number.isFinite(prop) && prop > orig ? prop : orig;
};

const pwQuiet = (nowMs) => {
  const h = new Date(nowMs + 3 * 3600 * 1000).getUTCHours();
  return h >= PW.QUIET_FROM_H || h < PW.QUIET_TO_H;
};

/* Что пора сделать с записью прямо сейчас. Решение зависит только от
   строки и часов, поэтому его можно проверить тестом на любых датах. */
const pwPlan = (b, nowMs, { hasConfirmers = true } = {}) => {
  const plan = { expire: false, nudge: false, founders: false, warnClient: false };
  if (!b || b.status !== "pending") return plan;
  const deadline = pwDeadlineMs(b);
  const created  = new Date(b.created_at).getTime();
  if (!Number.isFinite(deadline) || !Number.isFinite(created)) return plan;
  if (deadline <= nowMs) { plan.expire = true; return plan; }

  const MIN = 60000;
  const leftMin = (deadline - nowMs) / MIN;
  const ageMin  = (nowMs - created) / MIN;
  const waitingClient = !!b.proposed_date;
  const quiet = pwQuiet(nowMs);

  if (!waitingClient && !quiet && hasConfirmers) {
    const k = +b.master_nudges || 0;
    const lastMs = k > 0 && b.master_nudged_at ? new Date(b.master_nudged_at).getTime() : created;
    const base = k === 0 ? PW.NUDGE_FIRST_MIN : k === 1 ? PW.NUDGE_SECOND_MIN : PW.NUDGE_DAILY_MIN;
    const gap  = Math.min(base, Math.max(PW.NUDGE_MIN_GAP_MIN, leftMin / 2));
    if (Number.isFinite(lastMs) && (nowMs - lastMs) / MIN >= gap) plan.nudge = true;
  }

  if (!waitingClient && !quiet && !b.founders_alerted_at) {
    const windowMin = (deadline - created) / MIN;
    const due = hasConfirmers
      ? Math.min(PW.FOUNDERS_MIN, Math.max(PW.FOUNDERS_FLOOR_MIN, windowMin / 2))
      : 0;                                            // напомнить некому — сообщаем сразу
    if (ageMin >= due) plan.founders = true;
  }

  if (!waitingClient && !quiet && !b.client_warned_at && b.client_telegram_id &&
      leftMin <= PW.CLIENT_WARN_MIN && ageMin >= PW.CLIENT_WARN_AGE_MIN) {
    plan.warnClient = true;
  }
  return plan;
};

// «2 ч 10 мин», «45 мин», «3 дн» — для сообщений
const pwHuman = (min) => {
  const m = Math.max(0, Math.round(min));
  if (m < 60) return `${m} мин`;
  if (m < 48 * 60) {
    const h = Math.floor(m / 60), r = m % 60;
    return h < 3 && r >= 5 ? `${h} ч ${r} мин` : `${Math.round(m / 60)} ч`;
  }
  return `${Math.round(m / 1440)} дн`;
};
// ── pw-rules:end

/* Карточка для фаундеров: кто, к кому, как связаться, что уже сделали.
   Контакты — главное: сигнал нужен, чтобы позвонить мастеру. */
const pwFoundersItem = async (b, nowMs, to, { expired = false, clientTold = false, delivered = null } = {}) => {
  const [{ data: m }, { data: cl }] = await Promise.all([
    b.master_id
      ? db.from("masters").select("name, phone, telegram_user_id, salon_id").eq("id", b.master_id).maybeSingle()
      : Promise.resolve({ data: null }),
    b.client_telegram_id
      ? db.from("clients").select("phone").eq("telegram_user_id", String(b.client_telegram_id)).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);
  const salonId = b.salon_id || m?.salon_id || null;
  let salon = null;
  if (salonId) {
    ({ data: salon } = await db.from("masters")
      .select("name, telegram_user_id, contact_phone, phone").eq("id", salonId).maybeSingle());
  }
  const tgLink = (id) => id ? `<a href="tg://user?id=${esc(id)}">${esc(id)}</a>` : "";
  // Номер из «поделиться контактом» приходит без плюса — дописываем, чтобы по нему можно было нажать
  const tel = (p) => { const s = String(p || "").trim(); return /^\d{10,15}$/.test(s) ? `+${s}` : s; };
  const contact = (tg, phone) => [tg ? `🆔 ${tgLink(tg)}` : "", phone ? `📞 ${esc(tel(phone))}` : ""]
    .filter(Boolean).join(" · ");
  const deadline = pwDeadlineMs(b);
  const ageMin = (Math.min(nowMs, deadline) - new Date(b.created_at).getTime()) / 60000;
  const nudges = +b.master_nudges || 0;

  let s = "";
  if (salon) {
    s += `🏛 <b>${esc(salon.name || "Салон")}</b>` +
      (contact(salon.telegram_user_id, salon.contact_phone || salon.phone) ? ` · ${contact(salon.telegram_user_id, salon.contact_phone || salon.phone)}` : "") + `\n`;
    s += `👩‍🎨 ${esc((m?.name || b.master_name || "Мастер").trim())}` +
      (contact(m?.telegram_user_id, m?.phone) ? ` · ${contact(m?.telegram_user_id, m?.phone)}` : "") + `\n`;
  } else {
    s += `👩‍🎨 <b>${esc((m?.name || b.master_name || "Мастер").trim())}</b>` +
      (contact(m?.telegram_user_id, m?.phone) ? ` · ${contact(m?.telegram_user_id, m?.phone)}` : "") + `\n`;
  }
  s += `👤 ${esc(b.client_name || "Клиент")}` + (cl?.phone ? ` · 📞 ${esc(tel(cl.phone))}` : "") + `\n`;
  s += `💇 ${esc(b.service_name || "Услуга")}` + (b.total_price ? ` · ${priceTag(b)}` : "") + `\n`;
  s += `📆 ${dateRu(b.booked_date)}, ${timeShort(b.booked_time)}` +
    (expired ? "" : ` — через ${pwHuman((deadline - nowMs) / 60000)}`) + `\n`;
  s += (expired ? `⏳ Ждала подтверждения ${pwHuman(ageMin)}` : `⏳ Ждёт ответа ${pwHuman(ageMin)}`) +
    ` · напоминаний мастеру: ${nudges}`;
  if (!to.length) {
    s += `\n⚠️ Напомнить некому: ни у мастера, ни у салона нет Telegram — карточка о записи никуда не ушла.`;
  } else if (delivered === 0) {
    s += `\n⚠️ Сообщения мастеру не доставляются — возможно, он заблокировал бота.`;
  }
  if (expired) {
    s += clientTold
      ? `\nКлиенту написали и предложили выбрать другое время.`
      : (b.client_telegram_id ? `\nКлиенту не писали: визит был больше трёх часов назад.` : `\nКлиента в Telegram нет — сообщить ему некуда.`);
  }
  return s;
};

const pwFoundersText = (kind, items) => {
  const one = items.length === 1;
  const head = kind === "expired"
    ? (one ? `⌛ <b>Запись сгорела без ответа мастера</b>` : `⌛ <b>Сгорели без ответа мастера: ${items.length}</b>`)
    : (one ? `🟡 <b>Мастер не подтверждает запись</b>` : `🟡 <b>Мастера не подтверждают записи: ${items.length}</b>`);
  const foot = kind === "expired"
    ? `\n\nСвяжитесь с мастером: клиент ушёл без записи.`
    : `\n\n${one ? "Свяжитесь с мастером." : "Свяжитесь с мастерами."} Все ждущие записи — /pending`;
  return `${head}\n\n` + items.join("\n\n") + foot;
};

// Напоминание мастеру. Счётчик сравнивается в самом запросе — выигрывает один проход
const pwNudge = async (b, nowMs) => {
  const k = +b.master_nudges || 0;
  const { data: won, error } = await db.from("bookings")
    .update({ master_nudges: k + 1, master_nudged_at: new Date(nowMs).toISOString() })
    .eq("id", b.id).eq("status", "pending").eq("master_nudges", k).select("id");
  if (error) { console.error(`⏳ Напоминание по записи ${b.id} не отмечено:`, error.message); return null; }
  if (!won?.length) return null;
  const leftMin = (pwDeadlineMs(b) - nowMs) / 60000;
  const ageMin  = (nowMs - new Date(b.created_at).getTime()) / 60000;
  const soon = leftMin <= PW.CLIENT_WARN_MIN;
  const res = await sendConfirmCards({ ...b, master_nudges: k + 1 },
    (soon ? `⏰ <b>Скоро визит — клиент всё ещё ждёт ответа</b>\n\n` : `⏳ <b>Клиент ждёт подтверждения</b>\n\n`) +
    bookingCard(b, b.salon_id ? b.master_name : null) + `\n\n` +
    `Запись ждёт ответа ${pwHuman(ageMin)}, до визита ${pwHuman(leftMin)}.\n` +
    `Если не ответить до начала, запись сгорит и клиент уйдёт искать другое время.`, "master_nudge");
  console.log(`⏳ Напоминание №${k + 1} по записи ${b.id}: доставлено ${res.delivered} из ${res.recipients}`);
  return res;
};

// Клиенту за 3 часа до визита — пока мастер молчит
const pwWarnClient = async (b) => {
  if (!(await claimOnce(b.id, "client_warned_at"))) return false;
  const mFull = await getMasterFull(b.master_id);
  const sent = await sendWithKeyboard(b.client_telegram_id,
    `⏳ <b>Мастер пока не подтвердил запись</b>\n\n` +
    `👩‍🎨 ${mFull?.name || b.master_name || "Мастер"}\n` +
    `💇 ${b.service_name || "Услуга"}\n` +
    `📆 ${dateRu(b.booked_date)}, ${timeShort(b.booked_time)}\n\n` +
    `Мы напомнили мастеру и сразу сообщим, как только он ответит. ` +
    `Пожалуйста, не выезжайте, пока не придёт подтверждение.\n\n` +
    `Если ответа не будет до начала визита, запись закроется — и мы поможем выбрать другое время.`,
    [[{ text: "❌ Отменить запись", callback_data: `client_cancel_${b.id}` }],
     [{ text: "✉️ Написать нам", web_app: { url: `${MINI_APP_URL}?startapp=help_${b.id}` } }]],
    { booking_id: b.id, kind: "pending_warn" });
  /* Не дошло — отметку не снимаем: заблокировавшему бота человеку мы иначе
     пытались бы писать каждые пять минут до самого визита. */
  console.log(`⏳ Клиент ${sent ? "предупреждён" : "НЕ предупреждён (не доставлено)"}: запись ${b.id} без ответа мастера`);
  return !!sent;
};

// Время визита наступило, подтверждения нет — закрываем запись
const pwExpire = async (b, nowMs, to, foundersOut, clientsThisRun) => {
  const { data: won, error } = await db.from("bookings")
    .update({ status: "cancelled", cancel_reason: "expired" })
    .eq("id", b.id).eq("status", "pending").select("id");
  if (error) { console.error(`⌛ Запись ${b.id} не закрыта:`, error.message); return; }
  if (!won?.length) return;                          // успели подтвердить или отменить
  const lateMin = (nowMs - pwDeadlineMs(b)) / 60000;
  const waitingClient = !!b.proposed_date;
  console.log(`⌛ Запись ${b.id} закрыта без подтверждения: визит ${b.booked_date} ${timeShort(b.booked_time)}, ` +
    `прошло ${Math.round(lateMin)} мин, напоминаний ${+b.master_nudges || 0}`);

  const recent = lateMin <= PW.LATE_FOUNDERS_MIN;
  // Серое «ожидает» в календарях больше не нужно
  deleteFromGcal(b.id).catch(() => {});
  deleteFromGcal(b.id, "salon").catch(() => {});
  deleteClientGcal(b.id).catch(() => {});

  let clientTold = false;
  const clientKey = String(b.client_telegram_id || "");
  if (recent && clientKey && lateMin <= PW.LATE_CLIENT_MIN) {
    const mFull = await getMasterFull(b.master_id);
    const sent = await sendWithKeyboard(b.client_telegram_id,
      (waitingClient ? `⌛ <b>Запись закрыта</b>\n\n` : `😔 <b>Мастер не подтвердил запись</b>\n\n`) +
      `👩‍🎨 ${mFull?.name || b.master_name || "Мастер"}\n` +
      `💇 ${b.service_name || "Услуга"}\n` +
      `📆 ${dateRu(b.booked_date)}, ${timeShort(b.booked_time)}\n\n` +
      (waitingClient
        ? `Мастер предлагал другое время, но ответа мы не получили, а время визита прошло.\n\n` +
          `Выберите новое время, когда будет удобно 👇`
        : `Время визита наступило, а подтверждения так и не пришло — запись закрыта. ` +
          `Простите: так быть не должно, мы разбираемся с мастером.\n\n` +
          `Выберите другое время — это займёт минуту 👇`),
      [[{ text: "📅 Выбрать другое время", web_app: { url: `${MINI_APP_URL}?startapp=m${b.master_id}` } }]],
      { booking_id: b.id, kind: "expired" });
    clientTold = !!sent;
    clientsThisRun.add(clientKey);
  }

  await closeMasterCard(b.id,
    waitingClient ? "⌛ <b>Запись закрыта</b>" : "⌛ <b>Запись сгорела</b>",
    { tail: waitingClient
        ? "Клиент не ответил на предложенное время, а время визита прошло."
        : "Вы не ответили до начала визита, и запись закрылась." +
          (clientTold ? " Клиенту написали, что визит не состоится." : "") });

  if (!recent) return;                               // давняя история: закрыли молча

  /* Мастер предложил другое время, а клиент промолчал — мастер своё
     сделал. Ни упрёка мастеру, ни сигнала «мастер не ответил». */
  if (waitingClient) return;

  /* Правка карточки приходит без звука — мастеру отдельное сообщение. Но
     только если закрыли вовремя: письмо «запись сгорела» о визите, который
     был полдня назад (бот лежал, первый проход после выката), мастера лишь
     озадачит. Фаундерам сигнал уходит в любом случае — им важно знать. */
  if (lateMin <= PW.LATE_CLIENT_MIN) {
    for (const id of to) {
      await send(id,
        `⌛ <b>Запись сгорела</b>\n\n` + bookingCard(b, b.salon_id ? b.master_name : null) + `\n\n` +
        `Её никто не подтвердил до начала визита, и клиент ушёл искать другое время. ` +
        `Новые записи лучше подтверждать сразу — клиент в это время ждёт.`,
        [], { booking_id: b.id, kind: "expired_master", audience: "master" });
    }
  }
  foundersOut.push(await pwFoundersItem(b, nowMs, to, { expired: true, clientTold }));
};

let pwRunning = false;
const runPendingWatch = async () => {
  if (pwRunning) return;
  pwRunning = true;
  try {
    const nowMs = Date.now();
    const { data: rows, error } = await db.from("bookings").select("*")
      .eq("status", "pending").order("booked_date").order("booked_time");
    if (error) { console.error("⏳ Неподтверждённые: запрос не выполнен —", error.message); return; }

    const foundersNew = [], foundersExpired = [];
    const clientsThisRun = new Set();    // одно разовое сообщение одному человеку за проход
    for (const b of rows || []) {
      if (String(b.client_name || "").startsWith("🔒")) continue;     // служебная блокировка времени
      try {
        const to = await confirmersFor(b);
        const plan = pwPlan(b, nowMs, { hasConfirmers: to.length > 0 });
        if (plan.expire) {
          /* Второе сообщение тому же клиенту в этот же проход не шлём — две
             сгоревшие записи одной секундой читаются как сбой. Запись
             закроется следующим проходом, через пять минут. */
          const lateMin = (nowMs - pwDeadlineMs(b)) / 60000;
          const clientKey = String(b.client_telegram_id || "");
          if (clientKey && lateMin <= PW.LATE_CLIENT_MIN && clientsThisRun.has(clientKey)) continue;
          await pwExpire(b, nowMs, to, foundersExpired, clientsThisRun);
          continue;
        }

        let delivered = null;
        if (plan.nudge) {
          const res = await pwNudge(b, nowMs);
          if (res) { delivered = res.delivered; b.master_nudges = (+b.master_nudges || 0) + 1; }
          /* Напоминание не дошло ни до кого (бота заблокировали, Telegram
             удалён) — ждать двух часов бессмысленно: достучаться может
             только человек. Фаундерам сразу. */
          if (res && res.recipients > 0 && res.delivered === 0 && !pwQuiet(nowMs)) plan.founders = true;
        }
        if (plan.founders && !b.founders_alerted_at && await claimOnce(b.id, "founders_alerted_at")) {
          foundersNew.push(await pwFoundersItem(b, nowMs, to, { delivered }));
        }
        const clientKey = String(b.client_telegram_id || "");
        if (plan.warnClient && !clientsThisRun.has(clientKey)) {
          if (await pwWarnClient(b)) clientsThisRun.add(clientKey);
        }
      } catch (e) {
        console.error(`⏳ Неподтверждённая запись ${b.id}:`, e.message);
      }
    }
    const silent = pwQuiet(nowMs);
    if (foundersNew.length)     await notifyFounders(pwFoundersText("new", foundersNew), { silent });
    if (foundersExpired.length) await notifyFounders(pwFoundersText("expired", foundersExpired), { silent });
    lastPass.pending = new Date().toISOString();
  } catch (e) {
    console.error("⏳ Неподтверждённые: сбой прохода —", e.message);
  } finally {
    pwRunning = false;
  }
};

// Первый проход — через минуту после старта, когда Realtime уже поднят
setTimeout(runPendingWatch, 60 * 1000);
setInterval(runPendingWatch, 5 * 60 * 1000);

// ════════════════════════════════════════════════════════════
// ПРОВЕРКА ДОСТАВКИ — бот сам сверяет обещанное клиенту с доставленным
// ════════════════════════════════════════════════════════════
/* 14 сентября Ilya: «получили ли клиенты напоминания? что сделать, чтобы
   мы больше никогда это не обсуждали?» За месяц бот замолкал по разным
   причинам: умер Realtime (25 августа), окно напоминания было уже тика
   (3 сентября), запрос падал на PGRST201 и тихо возвращал пустоту
   (4 сентября), обработчик новой записи падал сразу после карточки
   мастеру (с 3 по 14 сентября — клиенты не получали «Запись отправлена»).
   Каждый раз узнавали от людей, а не от бота.

   Общее у всех случаев одно: никто не сверял, что должно было уйти, с
   тем, что ушло. Теперь это делает сам бот раз в 5 минут, по журналу
   доставки. Для каждой записи он знает, что клиент должен получить и к
   какому сроку. Не дошло к сроку — один сигнал фаундерам с телефоном
   клиента. Подтверждение, которое не ушло вовсе, бот ещё и досылает сам.
   Каждое утро в 9:00 — отчёт за вчера. Нет отчёта — бот не работает. */

// ── audit-rules:start — чистые функции, проверяются тестом
const AUD = {
  GRACE_MIN:         10,    // «Запись отправлена», подтверждение, отказ, отмена — за 10 минут
  R24_WINDOW_H:      26,    // напоминание за сутки уходит с 26 до 12 ч до визита…
  R24_LEAD_H:        12,
  R24_MIN_AGE_H:     4,     // …и не раньше чем через 4 ч после создания записи
  R24_GRACE_MIN:     20,
  R1_WINDOW_MIN:     75,    // напоминание за час — с 75 до 10 минут до визита
  R1_NEED_LEAD_MIN:  20,    // требуем, только если подтвердили хотя бы за 20 минут
  R1_GRACE_MIN:      15,
  REVIEW_WAIT_MIN:   60,    // опрос — через час после конца сеанса…
  REVIEW_DONE_MIN:   15,    // …или через 15 минут после «Завершить»
  REVIEW_GRACE_MIN:  30,
};
const AUD_LABEL = {
  created:          "«Запись отправлена»",
  confirm:          "подтверждение записи",
  remind_24h:       "напоминание за сутки",
  remind_1h:        "напоминание за час",
  review:           "опрос после визита",
  declined:         "сообщение об отказе мастера",
  cancel_by_master: "сообщение об отмене мастером",
  expired:          "сообщение, что мастер не подтвердил",
};

/* Какие сообщения клиент должен был получить по записи и к какому сроку.
   [{ kind, dueMs, fromMs }]: после dueMs отсутствие доставки — проблема;
   доставка раньше fromMs не засчитывается (напоминание о прежнем времени
   ничего не говорит о новом). */
const expectedMessages = (b) => {
  const out = [];
  if (!b || !b.client_telegram_id || String(b.client_name || "").startsWith("🔒")) return out;
  const MIN = 60000, H = 3600000;
  const ts = (v) => (v ? new Date(v).getTime() : NaN);
  const start   = pwSlotMs(b.booked_date, b.booked_time);
  const created = ts(b.created_at);
  if (!Number.isFinite(start) || !Number.isFinite(created)) return out;
  const claim   = ts(b.client_confirm_notified_at);
  const changed = ts(b.status_changed_at);

  /* «Запись отправлена» — если запись создана клиентом, то есть ждала
     подтверждения. Созданную администратором сразу подтверждённой
     узнаём по отметке о подтверждении в ту же секунду. */
  const bornConfirmed = Number.isFinite(claim) && claim - created < 5000;
  if (!bornConfirmed) out.push({ kind: "created", dueMs: created + AUD.GRACE_MIN * MIN, fromMs: created - MIN });

  if (b.status === "confirmed" || b.status === "completed") {
    const confirmedAt = Number.isFinite(claim) ? claim
      : Number.isFinite(changed) && b.status === "confirmed" ? changed : created;
    out.push({ kind: "confirm", dueMs: confirmedAt + AUD.GRACE_MIN * MIN, fromMs: created - MIN });

    /* Правила — ровно те, по которым шлёт runReminders: «на завтра» ищет
       записи с датой визита = завтра, «через час» — с датой = сегодня.
       Запись на вечер того же дня, сделанная утром, «на завтра» не получает —
       и проверка этого не ждёт, иначе тревога была бы ложной. */
    const visitDay = pwSlotMs(b.booked_date, "00:00");
    const r24From = Math.max(start - AUD.R24_WINDOW_H * H, confirmedAt, created + AUD.R24_MIN_AGE_H * H, visitDay - 24 * H);
    if (r24From <= start - AUD.R24_LEAD_H * H && r24From < visitDay) {
      out.push({ kind: "remind_24h", dueMs: r24From + AUD.R24_GRACE_MIN * MIN, fromMs: start - AUD.R24_WINDOW_H * H - 5 * MIN });
    }
    const r1From = Math.max(start - AUD.R1_WINDOW_MIN * MIN, confirmedAt, visitDay);
    if (r1From <= start - AUD.R1_NEED_LEAD_MIN * MIN) {
      out.push({ kind: "remind_1h", dueMs: r1From + AUD.R1_GRACE_MIN * MIN, fromMs: start - AUD.R1_WINDOW_MIN * MIN - 5 * MIN });
    }
    const end  = start + (+b.duration_min || 60) * MIN;
    const done = ts(b.completed_at);
    const askAt = Number.isFinite(done) && done >= start
      ? done + AUD.REVIEW_DONE_MIN * MIN : end + AUD.REVIEW_WAIT_MIN * MIN;
    out.push({ kind: "review", dueMs: askAt + AUD.REVIEW_GRACE_MIN * MIN, fromMs: start });
  }

  if (Number.isFinite(changed)) {
    const reason = String(b.cancel_reason || "");
    if (b.status === "declined") {
      out.push({ kind: "declined", dueMs: changed + AUD.GRACE_MIN * MIN, fromMs: changed - MIN });
    } else if (b.status === "cancelled" && reason === "expired") {
      // Клиенту о сгоревшей пишем, только если закрыли не позже трёх часов после начала
      if (changed - pwDeadlineMs(b) <= PW.LATE_CLIENT_MIN * MIN) {
        out.push({ kind: "expired", dueMs: changed + AUD.GRACE_MIN * MIN, fromMs: changed - MIN });
      }
    } else if (b.status === "cancelled" &&
               (reason.startsWith("master:") || reason === "force_majeure") && start > changed) {
      out.push({ kind: "cancel_by_master", dueMs: changed + AUD.GRACE_MIN * MIN, fromMs: changed - MIN });
    }
  }
  return out;
};

// Дошло ли: ищем строку журнала этого вида не раньше fromMs
const deliveryState = (exp, logRows) => {
  const mine = (logRows || []).filter((r) => r.kind === exp.kind && new Date(r.created_at).getTime() >= exp.fromMs);
  if (mine.some((r) => r.ok)) return { state: "delivered" };
  /* Пропуск по решению человека — раньше настоящей ошибки: строка у него
     тоже ok=false, и без этой проверки он читался бы как отказ Telegram. */
  const skip = mine.filter((r) => String(r.error || "").startsWith(SKIP_MARK)).pop();
  if (skip) return { state: "skipped", reason: String(skip.error).slice(SKIP_MARK.length) };
  const fail = mine.filter((r) => !r.ok).pop();
  return fail ? { state: "failed", error: fail.error || "" } : { state: "missing" };
};

// Ошибка Telegram — человеческими словами
const humanSendError = (err) => {
  const e = String(err || "");
  if (/blocked/i.test(e)) return "клиент заблокировал бота";
  if (/chat not found|can't initiate/i.test(e)) return "клиент ни разу не открывал бота — писать ему нельзя";
  if (/deactivated/i.test(e)) return "аккаунт Telegram удалён";
  if (/нет Telegram/i.test(e)) return "у клиента нет Telegram";
  return e.slice(0, 120) || "неизвестная ошибка";
};
// ── audit-rules:end

let auditRunning = false;
let ledgerSinceMs = null;          // с какого момента журнал ведётся — раньше не судим

// Всё, что нужно для сверки: записи трёх видов и их строки журнала
const loadAuditBookings = async (nowMs) => {
  const sinceIso = new Date(nowMs - 48 * 3600 * 1000).toISOString();
  const [q1, q2, q3] = await Promise.all([
    db.from("bookings").select("*").in("status", ["confirmed", "completed"])
      .gte("booked_date", minskDateStr(-2)).lte("booked_date", minskDateStr(2)).not("client_telegram_id", "is", null),
    db.from("bookings").select("*").gte("created_at", sinceIso).not("client_telegram_id", "is", null),
    db.from("bookings").select("*").in("status", ["declined", "cancelled"])
      .gte("status_changed_at", sinceIso).not("client_telegram_id", "is", null),
  ]);
  for (const q of [q1, q2, q3]) if (q.error) throw new Error(q.error.message);
  const byId = new Map();
  for (const r of [...(q1.data || []), ...(q2.data || []), ...(q3.data || [])]) byId.set(r.id, r);
  const rows = [...byId.values()];
  const logs = {};
  if (rows.length) {
    const { data: lg, error } = await db.from("notification_log")
      .select("booking_id, kind, ok, error, created_at").in("booking_id", rows.map((r) => r.id)).eq("audience", "client");
    if (error) throw new Error(error.message);
    for (const r of lg || []) (logs[r.booking_id] ||= []).push(r);
  }
  return { rows, logs };
};

const runDeliveryAudit = async () => {
  if (auditRunning) return;
  auditRunning = true;
  try {
    const nowMs = Date.now();
    if (!ledgerSinceMs) {
      const { data, error } = await db.from("notification_log").select("created_at").order("created_at").limit(1);
      if (error) { if (!ledgerBroken) console.error("🔎 Проверка доставки: журнала нет —", error.message); return; }
      if (!data?.length) return;                    // журнал пуст — сверять пока не с чем
      ledgerSinceMs = new Date(data[0].created_at).getTime();
    }
    const { rows, logs } = await loadAuditBookings(nowMs);
    const problems = [];
    for (const b of rows) {
      for (const exp of expectedMessages(b)) {
        if (exp.dueMs > nowMs || exp.dueMs < ledgerSinceMs) continue;
        const st = deliveryState(exp, logs[b.id]);
        if (st.state === "delivered" || st.state === "skipped") continue;

        /* Подтверждение, которое не ушло вовсе (Realtime пропустил), досылаем
           сами — пока визит впереди. Захват той же отметкой, что у Realtime и
           сверки: второго сообщения не будет. */
        if (exp.kind === "confirm" && st.state === "missing" && !b.client_confirm_notified_at &&
            pwSlotMs(b.booked_date, b.booked_time) > nowMs &&
            await claimOnce(b.id, "client_confirm_notified_at")) {
          const res = await sendConfirmationToClient(b);
          if (res.msg) { console.warn(`🔎 Дослано подтверждение, которое не ушло: запись ${b.id}`); continue; }
          st.state = "failed"; st.error = res.error;
        }

        // Один сигнал на (запись, вид): первичный ключ не пустит второй
        const { error: ae } = await db.from("notification_alerts").insert({ booking_id: b.id, kind: exp.kind });
        if (ae) continue;
        problems.push({ b, exp, st });
        console.error(`🔎 Не дошло: ${AUD_LABEL[exp.kind] || exp.kind}, запись ${b.id} — ${st.state === "failed" ? st.error : "не отправлено"}`);
      }
    }
    if (problems.length) await notifyFounders(await auditAlertText(problems), { silent: pwQuiet(nowMs) });
    lastPass.audit = new Date().toISOString();
  } catch (e) {
    console.error("🔎 Проверка доставки: сбой прохода —", e.message);
  } finally {
    auditRunning = false;
  }
};

const auditAlertText = async (problems) => {
  const byBooking = new Map();
  for (const p of problems) (byBooking.get(p.b.id) || byBooking.set(p.b.id, { b: p.b, items: [] }).get(p.b.id)).items.push(p);
  const blocks = [];
  for (const { b, items } of byBooking.values()) {
    const { data: cl } = await db.from("clients").select("phone").eq("telegram_user_id", String(b.client_telegram_id)).maybeSingle();
    const phone = cl?.phone ? (/^\d{10,15}$/.test(String(cl.phone)) ? `+${cl.phone}` : cl.phone) : null;
    blocks.push(
      `👤 ${esc((b.client_name || "Клиент").trim())}` + (phone ? ` · 📞 ${esc(phone)}` : "") +
        ` · 🆔 <a href="tg://user?id=${esc(b.client_telegram_id)}">${esc(b.client_telegram_id)}</a>\n` +
      `👩‍🎨 ${esc((b.master_name || "Мастер").trim())} · ${dateRu(b.booked_date)}, ${timeShort(b.booked_time)}\n` +
      items.map(({ exp, st }) => `✗ ${AUD_LABEL[exp.kind] || exp.kind} — ` +
        (st.state === "failed" ? `не доставлено: ${humanSendError(st.error)}` : "бот его не отправил")).join("\n"));
  }
  const n = problems.length;
  return `❗️ <b>${n === 1 ? "Клиенту не дошло сообщение" : `Клиентам не дошли сообщения: ${n}`}</b>\n\n` +
    blocks.join("\n\n") +
    `\n\nЕсли визит скоро — позвоните клиенту. «Бот не отправил» — сбой у нас: напишите Claude.`;
};

// ── Утренний отчёт ────────────────────────────────────────────
const REPORT_HOUR = 9;
const WEEKDAY_RU = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];

/* Отчёт о доставке за день. Отвечает на вопрос «получили ли клиенты
   напоминания» раньше, чем его зададут. Нужен и по кнопке — /report. */
const buildDeliveryReport = async (dayIso, nowMs = Date.now()) => {
  const H = 3600000;
  const dayStart = pwSlotMs(dayIso, "00:00"), dayEnd = dayStart + 24 * H;
  const fromIso = new Date(dayStart).toISOString(), toIso = new Date(dayEnd).toISOString();
  const wd = WEEKDAY_RU[new Date(dayIso + "T12:00:00Z").getUTCDay()];
  const [visitsQ, createdQ, changedQ] = await Promise.all([
    db.from("bookings").select("*").eq("booked_date", dayIso),
    db.from("bookings").select("*").gte("created_at", fromIso).lt("created_at", toIso),
    db.from("bookings").select("*").in("status", ["declined", "cancelled"])
      .gte("status_changed_at", fromIso).lt("status_changed_at", toIso),
  ]);
  for (const q of [visitsQ, createdQ, changedQ]) if (q.error) throw new Error(q.error.message);
  const human   = (b) => !String(b.client_name || "").startsWith("🔒");
  const dayRows = (visitsQ.data || []).filter(human);
  const newRows = (createdQ.data || []).filter(human);
  const closed  = (changedQ.data || []).filter(human);
  const visits  = dayRows.filter((b) => b.status === "confirmed" || b.status === "completed");
  const lost    = dayRows.filter((b) => b.status === "cancelled" && b.cancel_reason === "expired");

  const all = new Map([...visits, ...newRows, ...closed].map((b) => [b.id, b]));
  const logs = {};
  if (all.size) {
    const { data: lg, error } = await db.from("notification_log")
      .select("booking_id, kind, ok, error, created_at").in("booking_id", [...all.keys()]).eq("audience", "client");
    if (error) throw new Error(error.message);
    for (const r of lg || []) (logs[r.booking_id] ||= []).push(r);
  }
  if (!ledgerSinceMs) {
    const { data } = await db.from("notification_log").select("created_at").order("created_at").limit(1);
    if (data?.length) ledgerSinceMs = new Date(data[0].created_at).getTime();
  }

  // Сколько сообщений нужно было, сколько дошло, что не так
  const tally = (rows, kinds) => {
    const s = { need: 0, ok: 0, unknown: 0, skipped: 0, bad: [] };
    for (const b of rows) {
      for (const e of expectedMessages(b)) {
        if (!kinds.includes(e.kind) || e.dueMs > nowMs) continue;
        const stPre = deliveryState(e, logs[b.id]);
        /* Отказ от опросов — не недоставка: такое сообщение и не
           полагалось. Считаем отдельно, в «сколько из скольких» не берём. */
        if (stPre.state === "skipped") { s.skipped++; continue; }
        s.need++;
        if (!ledgerSinceMs || e.dueMs < ledgerSinceMs) { s.unknown++; continue; }
        const st = stPre;
        if (st.state === "delivered") { s.ok++; continue; }
        s.bad.push(`${esc((b.client_name || "Клиент").trim())} → ${esc((b.master_name || "мастер").trim())}, ${timeShort(b.booked_time)}: ` +
          (st.state === "failed" ? humanSendError(st.error) : "бот не отправил"));
      }
    }
    return s;
  };
  const row = (title, s) => {
    if (!s.need && !s.skipped) return [];
    const known = s.need - s.unknown;
    const icon = s.bad.length ? "⚠️" : known ? "✅" : "▫️";
    return [`${icon} ${title}: ${known ? `${s.ok} из ${known}` : "—"}` +
      (s.skipped ? ` · ${s.skipped} не спрашивали — клиент отказался` : "") +
      (s.unknown ? ` · ещё ${s.unknown} до включения журнала — проверить нельзя` : ""),
      ...s.bad.map((l) => `   ✗ ${l}`)];
  };

  const lines = [`📋 <b>Отчёт за ${dateRu(dayIso)} (${wd})</b>`, ""];
  if (!visits.length) lines.push("Визитов не было.");
  else {
    lines.push(`Визитов: <b>${visits.length}</b>`);
    lines.push(...row("Подтверждения", tally(visits, ["confirm"])));
    lines.push(...row("Напоминания за сутки", tally(visits, ["remind_24h"])));
    lines.push(...row("Напоминания за час", tally(visits, ["remind_1h"])));
    lines.push(...row("Опросы после визита", tally(visits, ["review"])));
  }
  lines.push("");
  if (!newRows.length) lines.push("Новых записей не было.");
  else {
    const c = (f) => newRows.filter(f).length;
    lines.push(`Новых записей: <b>${newRows.length}</b> — подтверждено ${c((b) => b.status === "confirmed" || b.status === "completed")}, ` +
      `ждут ${c((b) => b.status === "pending")}, сгорело ${c((b) => b.status === "cancelled" && b.cancel_reason === "expired")}, ` +
      `отклонено ${c((b) => b.status === "declined")}, отменено ${c((b) => b.status === "cancelled" && b.cancel_reason !== "expired")}`);
    lines.push(...row("«Запись отправлена» клиенту", tally(newRows, ["created"])));
  }
  if (lost.length) {
    lines.push(`⌛ Сгорели без ответа мастера: ${lost.length}`);
    for (const b of lost) lines.push(`   ${esc((b.client_name || "Клиент").trim())} → ${esc((b.master_name || "мастер").trim())}, ${timeShort(b.booked_time)}`);
  }
  lines.push(...row("Сообщения об отказах, отменах и сгоревших записях", tally(closed, ["declined", "cancel_by_master", "expired"])));
  const hhmm = (iso) => (iso ? new Date(new Date(iso).getTime() + 3 * H).toISOString().slice(11, 16) : "—");
  lines.push("", `Бот на связи: напоминания ${hhmm(lastPass.reminders)}, проверка доставки ${hhmm(lastPass.audit)}.`);
  return lines.join("\n");
};

let reportRunning = false;
const runDailyReport = async () => {
  if (reportRunning) return;
  const nowMs = Date.now();
  if (new Date(nowMs + 3 * 3600 * 1000).getUTCHours() < REPORT_HOUR) return;
  reportRunning = true;
  try {
    // Отчёт за день — один: запись дня в таблице с первичным ключом
    const { error } = await db.from("bot_daily_reports").insert({ day: minskDateStr(0) });
    if (error) return;                          // уже отправлен (или патч v26 не применён)
    const text = await buildDeliveryReport(minskDateStr(-1), nowMs);
    const r = await notifyFounders(text);
    lastPass.report = new Date().toISOString();
    console.log(`📋 Утренний отчёт отправлен: ${r.sent} фаундер(ам)`);
  } catch (e) {
    console.error("📋 Утренний отчёт не собран:", e.message);
  } finally {
    reportRunning = false;
  }
};

if (setReportProvider) setReportProvider((dayIso) => buildDeliveryReport(dayIso));
setTimeout(() => { runDeliveryAudit(); runDailyReport(); }, 90 * 1000);
setInterval(() => { runDeliveryAudit(); runDailyReport(); }, 5 * 60 * 1000);

/* ── Срок хранения исполняется сам ───────────────────────────
   Политика обещает: история визитов живёт 3 года с даты последней
   записи, потом обезличивается, а профиль удаляется. Пока это была
   только бумага — в базе не удалялось ничего. Статья 4 требует не
   хранить данные дольше, чем нужно для цели, а алгоритм НЦЗПД прямо
   говорит: при превышении срока хранения данные подлежат удалению.

   Проходим раз в сутки. Берём тех, у кого последняя запись старше трёх
   лет, и прогоняем ту же процедуру, что по заявлению человека, только
   без уведомления: уведомлять некого — срок истёк сам по себе.        */
const RETENTION_YEARS = 3;
let retentionRunning = false;
const runRetention = async () => {
  if (retentionRunning) return;
  retentionRunning = true;
  try {
    const edge = new Date();
    edge.setFullYear(edge.getFullYear() - RETENTION_YEARS);
    const edgeIso = edge.toISOString();

    // Кто ещё числится клиентом и когда записывался в последний раз
    const { data: rows, error } = await db.from("bookings")
      .select("client_telegram_id, created_at").not("client_telegram_id", "is", null);
    if (error) { console.error("🗓 Срок хранения: не прочитать записи —", error.message); return; }
    const last = {};
    for (const r of rows || []) {
      const t = r.created_at || "";
      if (!last[r.client_telegram_id] || t > last[r.client_telegram_id]) last[r.client_telegram_id] = t;
    }
    const stale = Object.entries(last).filter(([, t]) => t && t < edgeIso).map(([tg]) => tg);
    if (!stale.length) { lastPass.retention = new Date().toISOString(); return; }

    console.log(`🗓 Срок хранения: ${stale.length} клиент(ов) без записей больше ${RETENTION_YEARS} лет — обезличиваем`);
    for (const tg of stale) {
      try {
        const done = await eraseClient(tg, "истёк срок хранения");
        eraseLog("истёк срок хранения", done);
      } catch (e) { console.error(`🗓 Срок хранения: клиент ${tg} —`, e.message); }
    }
    lastPass.retention = new Date().toISOString();
  } catch (e) {
    console.error("🗓 Срок хранения:", e.message);
  } finally {
    retentionRunning = false;
  }
};
setTimeout(runRetention, 3 * 60 * 1000);
setInterval(runRetention, 24 * 60 * 60 * 1000);

// ════════════════════════════════════════════════════════════
// GOOGLE CALENDAR INTEGRATION  — Bug #5
// ════════════════════════════════════════════════════════════

// Check if googleapis is available
let google = null;
try {
  google = require("googleapis").google;
  console.log("✅ googleapis loaded");
} catch (e) {
  console.warn("⚠️  googleapis not installed — Google Calendar features disabled.");
  console.warn("   Run: npm install googleapis  then redeploy to Railway.");
}

const getOAuth2Client = () => {
  if (!google || !GCAL_CLIENT_ID) return null;
  return new google.auth.OAuth2(GCAL_CLIENT_ID, GCAL_CLIENT_SECRET, GCAL_REDIRECT_URI);
};

const getGcalAuthUrl = (masterTgId) => {
  const oauth2 = getOAuth2Client();
  if (!oauth2) return "";
  return oauth2.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    // Narrowest scope that covers what we actually do: create/update/delete
    // events on the master's primary calendar. Must stay in sync with the
    // scope declared on the OAuth consent screen in Cloud Console.
    scope: ["https://www.googleapis.com/auth/calendar.events"],
    state: String(masterTgId),
  });
};

// Get stored tokens for master, return an auth client
const getMasterOAuth2 = async (masterTgId) => {
  if (!google) return null;
  const { data } = await db.from("master_gcal_tokens")
    .select("access_token, refresh_token, expiry_date")
    .eq("master_telegram_id", String(masterTgId))
    .single();
  if (!data?.refresh_token) {
    console.warn(`GCal: no token for master ${masterTgId} — not connected`);
    return null;
  }
  const oauth2 = getOAuth2Client();
  if (!oauth2) return null;
  oauth2.setCredentials({
    access_token:  data.access_token,
    refresh_token: data.refresh_token,
    expiry_date:   data.expiry_date,
  });
  // Persist refreshed tokens back to DB so they survive Railway restarts
  oauth2.on("tokens", async (newTokens) => {
    console.log(`🔄 GCal token refreshed for master ${masterTgId}`);
    await db.from("master_gcal_tokens").upsert({
      master_telegram_id: String(masterTgId),
      access_token:  newTokens.access_token,
      refresh_token: newTokens.refresh_token || data.refresh_token,
      expiry_date:   newTokens.expiry_date,
      updated_at:    new Date().toISOString(),
    }, { onConflict: "master_telegram_id" });
  });
  return oauth2;
};

// Bookings go straight to the master's primary calendar: creating a dedicated
// "Uspot Bookings" calendar would need the full `calendar` scope.
const ensureUspotCalendar = async (_auth) => "primary";

// Push a booking to master's Google Calendar
// isPending=true → grey "tentative" event; false → green "confirmed"
/* Одно и то же событие живёт в трёх календарях: мастера, клиента и салона.
   Колонки у каждого свои, поэтому цель передаём явно. */
const GCAL_COLS = {
  master: { ev: "gcal_event_id",       cal: "gcal_calendar_id" },
  salon:  { ev: "salon_gcal_event_id", cal: "salon_gcal_calendar_id" },
};

/* Календарь салона принадлежит Telegram, записанному на строке салона —
   это директор или тот, кого он поставил владельцем кабинета. У мастеров
   салона Telegram чаще всего нет вовсе, поэтому привязка к салону, а не
   к исполнителю, — единственный способ, чтобы календарь вообще работал. */
const salonTgFor = async (masterId) => {
  const m = await getMasterFull(masterId);
  if (!m?.salon_id) return null;
  const { data } = await db.from("masters")
    .select("telegram_user_id").eq("id", m.salon_id).single();
  return data?.telegram_user_id ? String(data.telegram_user_id) : null;
};

const pushToGcal = async (booking, masterTgId, masterName, isPending = false, target = "master") => {
  if (!google || !GCAL_CLIENT_ID) { console.log("GCal: googleapis or client_id missing"); return; }
  const auth = await getMasterOAuth2(masterTgId);
  if (!auth) {
    console.log(`GCal: master ${masterTgId} has not connected Google Calendar — skipping`);
    return;
  }
  console.log(`GCal: pushing booking ${booking.id} for master ${masterTgId} (${isPending?"pending":"confirmed"})`);
  const calendar = google.calendar({ version: "v3", auth });
  let calId;
  try {
    calId = await ensureUspotCalendar(auth);
    console.log(`GCal: using calendar ${calId}`);
  } catch (e) {
    console.error(`GCal: ensureUspotCalendar failed — ${e.message}`);
    throw e;
  }

  const masterAddrForEvent = fmtAddr((await getMasterFull(booking.master_id))?.location || "");
  // Build event times (Minsk UTC+3)
  const dur = booking.duration_min || 60;
  const startIso = `${booking.booked_date}T${(booking.booked_time || "09:00:00").slice(0,5)}:00`;
  const startMs  = new Date(`${startIso}+03:00`).getTime();
  const endMinsKMs = startMs + dur * 60000 + 3 * 60 * 60 * 1000;
  const endIso     = new Date(endMinsKMs).toISOString().slice(0, 19);

  /* В календаре салона мастеров много — без имени исполнителя событие
     невозможно прочитать. У мастера в его личном календаре имя лишнее. */
  const who = target === "salon" && masterName ? ` · ${masterName}` : "";
  const event = {
    summary: isPending
      ? `⏳ ${booking.service_name || "Услуга"} — ${booking.client_name || "Клиент"}${who} (ожидает)`
      : `✅ ${booking.service_name || "Услуга"} — ${booking.client_name || "Клиент"}${who}`,
    description:
      `Клиент: ${booking.client_name || "—"}\n` +
      (target === "salon" ? `Мастер: ${masterName || "—"}\n` : "") +
      `Услуга: ${booking.service_name || "—"}\n` +
      `Цена: ${priceTag(booking)}\n` +
      (booking.client_notes ? `Пожелания: ${booking.client_notes}\n` : "") +
      `Статус: ${isPending ? "Ожидает подтверждения" : "Подтверждено"}\n` +
      `\nUspot Booking ID: ${booking.id}`,
    location: masterAddrForEvent || undefined,
    start: { dateTime: `${startIso}+03:00`, timeZone: "Europe/Minsk" },
    end:   { dateTime: `${endIso}+03:00`,   timeZone: "Europe/Minsk" },
    status: isPending ? "tentative" : "confirmed",
    colorId: isPending ? "8" : "3", // 8=graphite (pending), 3=green (confirmed)
    extendedProperties: {
      private: { uspot_booking_id: booking.id }
    },
  };

  try {
    const { data: created } = await calendar.events.insert({
      calendarId: calId,
      requestBody: event,
    });
    const C = GCAL_COLS[target] || GCAL_COLS.master;
    await db.from("bookings")
      .update({ [C.ev]: created.id, [C.cal]: calId })
      .eq("id", booking.id);
    console.log(`✅ GCal (${target}) event created (${isPending?"pending":"confirmed"}): ${created.id} for booking ${booking.id}`);
  } catch (e) {
    if (isDeadGrant(e)) { await dropDeadGrant(masterTgId, "запись в календарь мастера"); return; }
    if (e.message?.includes("Insufficient Permission")) {
      console.error(`❌ GCal permission denied for master ${masterTgId}. Their token was issued without calendar.events scope. They must disconnect and reconnect Google Calendar in the app.`);
      // Notify master via Telegram so they know to reconnect
      send(masterTgId,
        `⚠️ <b>Google Календарь: нет доступа</b>\n\n` +
        `Ваш токен устарел и больше не имеет нужных прав.\n\n` +
        `Пожалуйста, зайдите в <b>Профиль → Google Календарь</b> и переподключите его. Это займёт 30 секунд.`
      );
    } else {
      console.error("GCal insert failed:", e.message);
    }
  }
};

// Update GCal event when booking is confirmed (pending → confirmed)
/* ─── Календарь клиента ───────────────────────────────────────────
   То же самое, что у мастера, но с другой стороны стойки: клиент видит
   не «услуга — имя клиента», а «услуга у мастера». Токены берутся из той
   же таблицы: она ключуется по Telegram ID, поэтому человек, подключивший
   календарь однажды, получает записи в обеих ролях.                    */
const clientEventBody = (booking, masterName, isPending, masterAddr = "") => {
  const dur = booking.duration_min || 60;
  const startIso = `${booking.booked_date}T${(booking.booked_time || "09:00:00").slice(0, 5)}:00`;
  const startMs  = new Date(`${startIso}+03:00`).getTime();
  const endIso   = new Date(startMs + dur * 60000 + 3 * 60 * 60 * 1000).toISOString().slice(0, 19);
  return {
    summary: isPending
      ? `⏳ ${booking.service_name || "Услуга"} — ${masterName} (ожидает подтверждения)`
      : `✅ ${booking.service_name || "Услуга"} — ${masterName}`,
    description:
      `Мастер: ${masterName}\n` +
      `Услуга: ${booking.service_name || "—"}\n` +
      `Стоимость: ${priceTag(booking)}\n` +
      `Статус: ${isPending ? "Ожидает подтверждения мастера" : "Подтверждено"}\n` +
      `\nЗапись через Uspot · ${MINI_APP_URL}`,
    // Адрес в отдельном поле: календарь сам делает из него карту и маршрут
    location: masterAddr || undefined,
    start: { dateTime: `${startIso}+03:00`, timeZone: "Europe/Minsk" },
    end:   { dateTime: `${endIso}+03:00`,   timeZone: "Europe/Minsk" },
    status: isPending ? "tentative" : "confirmed",
    colorId: isPending ? "8" : "3",
    extendedProperties: { private: { uspot_booking_id: booking.id, uspot_side: "client" } },
  };
};

const pushClientGcal = async (booking, masterName, isPending = false) => {
  const tg = booking.client_telegram_id;
  if (!google || !GCAL_CLIENT_ID || !tg) return;
  const auth = await getMasterOAuth2(tg);
  if (!auth) return;                       // клиент не подключал календарь — молча пропускаем
  const calendar = google.calendar({ version: "v3", auth });
  try {
    const { data: created } = await calendar.events.insert({
      calendarId: "primary",
      requestBody: clientEventBody(booking, masterName, isPending,
        fmtAddr((await getMasterFull(booking.master_id))?.location || "")),
    });
    await db.from("bookings")
      .update({ client_gcal_event_id: created.id, client_gcal_calendar_id: "primary" })
      .eq("id", booking.id);
    console.log(`✅ GCal клиента: событие ${created.id} для записи ${booking.id}`);
  } catch (e) {
    if (isDeadGrant(e)) return dropDeadGrant(tg, "запись в календарь клиента");
    console.error("GCal клиента (создание):", e.message);
  }
};

const updateClientGcal = async (booking, masterName, isPending = false) => {
  const tg = booking.client_telegram_id;
  if (!google || !GCAL_CLIENT_ID || !tg) return;
  const { data: bk } = await db.from("bookings")
    .select("client_gcal_event_id, client_gcal_calendar_id").eq("id", booking.id).single();
  // Событие могло не создаться (клиент подключил календарь позже) — тогда создаём
  if (!bk?.client_gcal_event_id) return pushClientGcal(booking, masterName, isPending);
  const auth = await getMasterOAuth2(tg);
  if (!auth) return;
  const calendar = google.calendar({ version: "v3", auth });
  try {
    await calendar.events.patch({
      calendarId: bk.client_gcal_calendar_id || "primary",
      eventId: bk.client_gcal_event_id,
      requestBody: clientEventBody(booking, masterName, isPending,
        fmtAddr((await getMasterFull(booking.master_id))?.location || "")),
    });
    console.log(`✅ GCal клиента: событие обновлено для записи ${booking.id}`);
  } catch (e) {
    if (isDeadGrant(e)) return dropDeadGrant(tg, "обновление календаря клиента");
    console.error("GCal клиента (обновление):", e.message);
  }
};

const deleteClientGcal = async (bookingId) => {
  if (!google || !GCAL_CLIENT_ID) return;
  const { data: bk } = await db.from("bookings")
    .select("client_gcal_event_id, client_gcal_calendar_id, client_telegram_id")
    .eq("id", bookingId).single();
  if (!bk?.client_gcal_event_id || !bk.client_telegram_id) return;
  const auth = await getMasterOAuth2(bk.client_telegram_id);
  if (!auth) return;
  const calendar = google.calendar({ version: "v3", auth });
  try {
    await calendar.events.delete({
      calendarId: bk.client_gcal_calendar_id || "primary", eventId: bk.client_gcal_event_id,
    });
    console.log(`🗑️  GCal клиента: событие удалено для записи ${bookingId}`);
  } catch (e) {
    if (isDeadGrant(e)) return dropDeadGrant(bk.client_telegram_id, "удаление в календаре клиента");
    console.warn("GCal клиента (удаление):", e.message);
  }
};

const confirmGcalEvent = async (bookingId, masterTgId, target = "master", masterName = "") => {
  if (!google || !GCAL_CLIENT_ID) return;
  const C = GCAL_COLS[target] || GCAL_COLS.master;
  try {
    const { data: bk } = await db.from("bookings")
      .select(`${C.ev}, ${C.cal}, service_name, client_name`)
      .eq("id", bookingId).single();
    if (!bk?.[C.ev]) return;
    const auth = await getMasterOAuth2(masterTgId);
    if (!auth) return;
    const who = target === "salon" && masterName ? ` · ${masterName}` : "";
    const calendar = google.calendar({ version: "v3", auth });
    await calendar.events.patch({
      calendarId: bk[C.cal],
      eventId: bk[C.ev],
      requestBody: {
        summary: `✅ ${bk.service_name || "Услуга"} — ${bk.client_name || "Клиент"}${who}`,
        status: "confirmed",
        colorId: "3", // green
      },
    });
    console.log(`✅ GCal (${target}) event updated to confirmed: ${bk[C.ev]}`);
  } catch (e) {
    console.error(`GCal (${target}) confirm update failed:`, e.message);
  }
};

// Delete calendar event when booking is cancelled
const deleteFromGcal = async (bookingId, target = "master") => {
  if (!google || !GCAL_CLIENT_ID) return;
  const C = GCAL_COLS[target] || GCAL_COLS.master;
  const { data: bk } = await db.from("bookings")
    .select(`${C.ev}, ${C.cal}, master_id`)
    .eq("id", bookingId).single();
  if (!bk?.[C.ev]) return;

  // Чей календарь: у салона — его собственный Telegram, у мастера — свой
  const ownerTg = target === "salon"
    ? await salonTgFor(bk.master_id)
    : (await getMasterFull(bk.master_id))?.telegram_user_id;
  if (!ownerTg) return;

  const auth = await getMasterOAuth2(String(ownerTg));
  if (!auth) return;
  const calendar = google.calendar({ version: "v3", auth });
  try {
    await calendar.events.delete({ calendarId: bk[C.cal], eventId: bk[C.ev] });
    await db.from("bookings").update({ [C.ev]: null, [C.cal]: null }).eq("id", bookingId);
    console.log(`🗑️  GCal (${target}) event deleted for booking ${bookingId}`);
  } catch (e) {
    console.warn(`GCal (${target}) delete failed:`, e.message);
  }
};

/* Обёртка: то же событие в календарь салона. Вызывается рядом с мастерским,
   отдельно — потому что у салона свой владелец и свои колонки. */
const pushSalonGcal = async (booking, masterName, isPending = false) => {
  const tg = await salonTgFor(booking.master_id);
  if (!tg) return;                      // запись не салонная или салон без Telegram
  await pushToGcal(booking, tg, masterName, isPending, "salon");
};
const confirmSalonGcal = async (bookingId, masterId, masterName) => {
  const tg = await salonTgFor(masterId);
  if (!tg) return;
  await confirmGcalEvent(bookingId, tg, "salon", masterName);
};

// ════════════════════════════════════════════════════════════
// RECONCILIATION — safety net for events Realtime never delivered
// Realtime is the ONLY trigger for master alerts and calendar sync, so a dead
// channel loses bookings silently (incident 2026-08-25). Every 10 min we sweep
// recent bookings and repair what was missed.
//   • Calendar: `gcal_event_id` in the DB is the marker, so this is idempotent
//     and keeps working across restarts.
//   • Master alert: the schema has no "notified" column, so it is guarded by an
//     in-memory set seeded at boot with everything created BEFORE this process
//     started — those were the previous process's responsibility and are never
//     re-announced. Anything created after boot is fair game for repair.
// ════════════════════════════════════════════════════════════
const RECONCILE_WINDOW_MIN = 90;
const RECONCILE_EVERY_MS   = 10 * 60 * 1000;
const MAX_GCAL_ATTEMPTS    = 3;   // stop retrying a booking that keeps failing
const gcalAttempts = {};
let reconcileReady   = false;
let reconcileRunning = false;

const seedHandledBookings = async (cutoffIso) => {
  try {
    const since = new Date(Date.now() - RECONCILE_WINDOW_MIN * 60000).toISOString();
    const { data } = await db.from("bookings")
      .select("id").gte("created_at", since).lt("created_at", cutoffIso);
    (data || []).forEach((r) => handledBookings.add(r.id));
    console.log(`🩹 Reconcile: seeded ${(data || []).length} pre-existing booking(s) — they will not be re-announced`);
  } catch (e) {
    console.error("🩹 Reconcile: seed failed:", e.message);
  } finally {
    reconcileReady = true;
  }
};

const reconcileBookings = async () => {
  if (reconcileRunning || !reconcileReady) return;
  reconcileRunning = true;
  try {
    const since = new Date(Date.now() - RECONCILE_WINDOW_MIN * 60000).toISOString();
    const { data: rows, error } = await db.from("bookings")
      .select("*").gte("created_at", since).in("status", ["pending", "confirmed"]);
    if (error) { console.error("🩹 Reconcile: query failed:", error.message); return; }
    if (!rows?.length) return;

    const { data: toks } = await db.from("master_gcal_tokens").select("master_telegram_id");
    const connected = new Set((toks || []).map((t) => String(t.master_telegram_id)));

    const masterCache = {};
    let repaired = 0;

    for (const b of rows) {
      if (b.client_name?.startsWith("🔒")) continue;   // manual slot blocks, not real bookings
      if (!b.master_id) continue;

      if (!masterCache[b.master_id]) {
        const { data: m } = await db.from("masters")
          .select("name, telegram_user_id").eq("id", b.master_id).single();
        masterCache[b.master_id] = m || {};
      }
      const m  = masterCache[b.master_id];
      const tg = m.telegram_user_id ? String(m.telegram_user_id) : null;

      /* (a0) Календарь салона: у мастеров салона Telegram обычно нет,
         поэтому проверка connected по мастеру сюда не годится — сверяем
         отдельно по самой записи. */
      if (!b.salon_gcal_event_id && b.salon_id) {
        try { await pushSalonGcal(b, m.name || "Мастер", b.status === "pending"); }
        catch (e) { console.error(`🩹 Reconcile: GCal салона для ${b.id}:`, e.message); }
      }

      // (a) Calendar catch-up
      if (!b.gcal_event_id && tg && connected.has(tg)) {
        const tries = gcalAttempts[b.id] || 0;
        if (tries < MAX_GCAL_ATTEMPTS) {
          gcalAttempts[b.id] = tries + 1;
          console.warn(`🩹 Reconcile: booking ${b.id} has no calendar event — pushing (attempt ${tries + 1})`);
          try {
            await pushToGcal(b, tg, m.name || "Мастер", b.status === "pending");
            repaired++;
          } catch (e) {
            console.error(`🩹 Reconcile: GCal push failed for ${b.id}:`, e.message);
          }
        }
      }

      /* (a2) Клиенту не сообщили о подтверждении.
         Realtime — единственный источник этого уведомления, и когда он
         молчит, человек просто не узнаёт, что его ждут. Отметка в базе
         делает починку идемпотентной и переживает перезапуск. */
      /* Захват вместо проверки: снимок строк сделан одним запросом в
         начале сверки, и за время цикла Realtime мог уже отправить своё
         сообщение. Условный запрос решает это в базе, а не по таймингу.
         Формулировка — та же, что в Realtime: два пути не должны
         говорить об одной записи разными словами. */
      if (b.status === "confirmed" && b.client_telegram_id &&
          !b.client_confirm_notified_at && await claimOnce(b.id, "client_confirm_notified_at")) {
        console.warn(`🩹 Сверка: клиенту не сообщили о подтверждении записи ${b.id} — отправляю`);
        // Отметка уже стоит — её поставил захват перед отправкой
        const res = await sendConfirmationToClient(b, m.name || null);
        if (res.msg) {
          if (tg) confirmGcalEvent(b.id, tg).catch(() => {});
          updateClientGcal(b, m.name || "Мастер", false).catch(() => {});
          repaired++;
        } else {
          console.error(`🩹 Сверка: не удалось сообщить о подтверждении ${b.id}:`, res.error);
        }
      }

      // (b) Master alert catch-up — only bookings this process never saw
      if (!handledBookings.has(b.id)) {
        handledBookings.add(b.id);
        if (b.status === "pending") {
          console.warn(`🩹 Reconcile: booking ${b.id} was never announced — alerting master`);
          // Тем же, кому уходит карточка при создании: мастеру и администраторам салона
          const cards = await sendConfirmCards(b,
            `📅 <b>Новая запись!</b>\n\n` +
            `👤 ${b.client_name || "Клиент"}\n` +
            `💇 ${b.service_name || "Услуга"}\n` +
            `📆 ${dateRu(b.booked_date)}, ${timeShort(b.booked_time)}\n` +
            `💳 ${priceTag(b)}\n` +
            (b.salon_id ? `👩‍🎨 ${m.name || b.master_name || "Мастер"}\n` : "") +
            `\nПодтвердите или предложите другое время:`
          );
          if (cards.delivered) repaired++;
        }
      }
    }
    if (repaired) console.log(`🩹 Reconcile: repaired ${repaired} item(s)`);
  } catch (e) {
    console.error("🩹 Reconcile: unexpected error:", e.message);
  } finally {
    reconcileRunning = false;
  }
};

// Boot: seed first (so we never announce what the previous process owned), then sweep.
setTimeout(async () => {
  await seedHandledBookings(BOOT_AT);
  reconcileBookings();
}, 30 * 1000);
setInterval(reconcileBookings, RECONCILE_EVERY_MS);

// Keep in-memory guards bounded. Re-seed on clear, otherwise the next sweep
// would treat everything in the window as unannounced and spam the masters.
setInterval(async () => {
  handledBookings.clear();
  for (const k of Object.keys(gcalAttempts)) delete gcalAttempts[k];
  await seedHandledBookings(new Date().toISOString());
  console.log("🧹 Reconcile caches cleared and re-seeded");
}, 24 * 60 * 60 * 1000);

// ════════════════════════════════════════════════════════════
// EXPRESS HTTP SERVER
// ════════════════════════════════════════════════════════════
const path = require("path");
const app = express();
app.use(cors());
app.use(express.json());

/* Страницы сайта бот больше не раздаёт своими копиями. Они жили в двух
   папках сразу, расходились молча и однажды уже разошлись: сайт обновили,
   а бот месяц отдавал политику со старым адресом и чужой почтой. Теперь
   источник один — uspot.by, который выкатывается одной командой.
   Постоянный редирект, чтобы старые ссылки и Google не сломались. */
app.get("/", (_req, res) => res.redirect(301, "https://uspot.by/home"));

/* Этот домен — сервер API, а не сайт, и в поиске ему делать нечего.
   Google этого сам не знает: он выудил строку адреса из кода мини-аппа
   на uspot.by, сходил сюда GET-запросом, получил 404 и прислал письмо
   «страницы не индексируются». Запрещаем обход целиком — писем больше
   не будет, а в индекс отсюда ничего и не просилось.

   Исключение — /m/: отсюда отдаётся картинка превью для ссылок
   uspot.by/m/<слаг>. Читают ли мессенджеры robots.txt, мы не
   проверяли, и полагаться на «скорее всего не читают» не стали:
   превью — наш рекламный носитель, терять его из-за догадки нельзя.
   Разрешение действует только на этот путь, всё остальное закрыто.
   Правило длиннее запрета, поэтому побеждает именно оно. */
app.get("/robots.txt", (_req, res) =>
  res.type("text/plain").send("User-agent: *\nDisallow: /\nAllow: /m/\n"));

// Serve moderation dashboard from this repo so it's always reachable
app.get("/moderation", (_req, res) => {
  res.sendFile(path.join(__dirname, "uspot-moderation.html"));
});

// Privacy policy — required for Google OAuth verification
app.get("/privacy", (_req, res) => res.redirect(301, "https://uspot.by/privacy"));
app.get("/compliance-report", (_req, res) => res.redirect(301, "https://uspot.by/compliance-report"));

// ── Telegram webhook endpoints ────────────────────────────
app.post("/webhook/main", (req, res) => {
  bot.processUpdate(req.body);
  res.sendStatus(200);
});

app.post("/webhook/founders", (req, res) => {
  if (processFoundersUpdate) processFoundersUpdate(req.body);
  res.sendStatus(200);
});

/* ── Снятые открытые отправки ──────────────────────────────────────
   POST /notify, POST /notify_reschedule и GET /notify_test принимали
   кого угодно: адресата брали из тела запроса, текст и кнопки — тоже.
   То есть любой человек в интернете мог разослать от имени Uspot любой
   текст со ссылкой-кнопкой любому Telegram id — готовая витрина для
   фишинга, и жалоба пришла бы на наш бот.
   Отправку оставили только там, где сервер сам знает и адресата, и текст:
   см. POST /notify/cancelled ниже. Заглушки отвечают 410 и пишут в лог —
   чтобы давно открытая вкладка со старой сборкой не молчала, а была видна. */
const goneNotify = (name) => (req, res) => {
  console.warn(`🚫 ${name}: отключён (открытая отправка). Источник: ${req.ip || "?"}`);
  res.status(410).json({ error: "endpoint_removed", use: "POST /notify/cancelled" });
};
app.post("/notify", goneNotify("POST /notify"));
app.post("/notify_reschedule", goneNotify("POST /notify_reschedule"));

// ════════════════════════════════════════════════════════════
// АУТЕНТИФИКАЦИЯ КЛИЕНТА
// ════════════════════════════════════════════════════════════
// Раньше личность приходила из initDataUnsafe и никем не проверялась,
// а вне Telegram подставлялась общая заглушка — все посетители сайта
// становились одним человеком. Теперь личность подтверждает Telegram,
// а подпись проверяем здесь, токеном бота.
//
// Два источника, одна проверка:
//   • Mini App внутри Telegram — initData (ключ HMAC("WebAppData", token));
//   • Login Widget на сайте    — payload виджета (ключ SHA256(token)).
//
// В ответ отдаём сессию: подписанную строку, которую фронт кладёт в
// localStorage и присылает при записи. Подделать её без секрета нельзя.

const crypto = require("crypto");
const AUTH_TTL_SEC     = 60 * 60 * 24 * 30;      // сессия на 30 дней
const AUTH_MAX_AGE_SEC = 60 * 60 * 24;           // подпись Telegram не старше суток
const SESSION_SECRET   = crypto.createHash("sha256").update("uspot-session:" + (BOT_TOKEN || "")).digest();

const checkString = (obj) => Object.keys(obj).filter(k => k !== "hash").sort()
  .map(k => `${k}=${obj[k]}`).join("\n");

// Login Widget: ключ — SHA256 от токена бота
const verifyWidget = (data) => {
  const secret = crypto.createHash("sha256").update(BOT_TOKEN).digest();
  const calc = crypto.createHmac("sha256", secret).update(checkString(data)).digest("hex");
  return calc === data.hash;
};

// Mini App: ключ — HMAC("WebAppData", токен бота)
const verifyInitData = (initData) => {
  const params = new URLSearchParams(initData);
  const obj = {}; for (const [k, v] of params) obj[k] = v;
  if (!obj.hash) return null;
  const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const calc = crypto.createHmac("sha256", secret).update(checkString(obj)).digest("hex");
  if (calc !== obj.hash) return null;
  try { return { ...obj, user: JSON.parse(obj.user || "null") }; } catch { return null; }
};

const signSession = (tgId) => {
  const body = Buffer.from(JSON.stringify({ id: String(tgId), exp: Math.floor(Date.now() / 1000) + AUTH_TTL_SEC })).toString("base64url");
  const sig  = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  return `${body}.${sig}`;
};

// Возвращает telegram id или null. Используется и здесь, и позже при записи.
const readSession = (token) => {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [body, sig] = token.split(".");
  const expect = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  // сравнение постоянного времени — чтобы подпись нельзя было подобрать по таймингу
  const a = Buffer.from(sig || "", "utf8"), b = Buffer.from(expect, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString());
    if (!p.id || !p.exp || p.exp < Math.floor(Date.now() / 1000)) return null;
    return String(p.id);
  } catch { return null; }
};

// POST /auth/telegram  { mode: "widget"|"initdata", payload }
app.post("/auth/telegram", async (req, res) => {
  try {
    const { mode, payload } = req.body || {};
    let user = null, authDate = 0;

    if (mode === "initdata") {
      const d = verifyInitData(payload);
      if (!d?.user?.id) return res.status(401).json({ error: "bad_signature" });
      user = d.user; authDate = +d.auth_date || 0;
    } else if (mode === "widget") {
      if (!payload?.hash || !verifyWidget(payload)) return res.status(401).json({ error: "bad_signature" });
      user = payload; authDate = +payload.auth_date || 0;
    } else {
      return res.status(400).json({ error: "bad_mode" });
    }

    if (!authDate || (Date.now() / 1000 - authDate) > AUTH_MAX_AGE_SEC) {
      return res.status(401).json({ error: "expired" });
    }

    const tgId = String(user.id);
    const name = [user.first_name, user.last_name].filter(Boolean).join(" ") || "Клиент";
    await db.from("clients").upsert(
      { telegram_user_id: tgId, name, photo_url: user.photo_url || null },
      { onConflict: "telegram_user_id" }
    );
    const { data: row } = await db.from("clients")
      .select("name, phone, photo_url, bio").eq("telegram_user_id", tgId).single();

    res.json({
      ok: true,
      token: signSession(tgId),
      client: { telegram_user_id: tgId, name: row?.name || name,
                phone: row?.phone || null, photo_url: row?.photo_url || user.photo_url || null,
                bio: row?.bio || "" },
    });
  } catch (e) {
    console.error("auth error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// GET /auth/me?token=... — фронт проверяет сохранённую сессию при загрузке
app.get("/auth/me", async (req, res) => {
  const tgId = readSession(req.query.token);
  if (!tgId) return res.status(401).json({ error: "invalid_session" });
  const { data: row } = await db.from("clients")
    .select("name, phone, photo_url, bio").eq("telegram_user_id", tgId).single();
  res.json({ ok: true, client: { telegram_user_id: tgId, name: row?.name || "Клиент",
             phone: row?.phone || null, photo_url: row?.photo_url || null, bio: row?.bio || "" } });
});

// ════════════════════════════════════════════════════════════
// СОЗДАНИЕ ЗАПИСИ — только здесь
// ════════════════════════════════════════════════════════════
// Раньше браузер писал в bookings напрямую публичным ключом: этот ключ
// лежит в исходниках страницы, поэтому кто угодно мог отправить бронь от
// чужого имени, на занятое время и с любой ценой. Теперь запись создаёт
// бот сервисным ключом, а публичному ключу вставка в bookings закрыта.
//
// Ничему из присланного не верим: цену и длительность берём из услуги в
// базе, занятость и рабочие часы проверяем сами, личность — из сессии.

const toMinutes = (t) => { const [h, m] = String(t || "0:0").split(":").map(Number); return h * 60 + (m || 0); };

/* ─── Акции при записи ────────────────────────────────────────────
   Правила — те же, что в приложении (promoAvailable / promoPriceOf):
   акция включена, сегодня по Минску она уже началась и ещё не кончилась,
   и если у неё есть число мест — места остались. У мастера салона
   действует акция салона на эту услугу; своя акция мастера важнее. */
const activePromoFor = async (master, serviceName, todayIso) => {
  const owners = [master.id, master.salon_id].filter(Boolean);
  const { data, error } = await db.from("promos").select("*")
    .in("master_id", owners).eq("service_name", serviceName).eq("is_active", true);
  if (error) { console.error("Акция для записи: запрос не выполнен —", error.message); return null; }
  const live = (data || []).filter((p) =>
    (!p.valid_from || p.valid_from <= todayIso) &&
    (!p.valid_until || p.valid_until >= todayIso) &&
    (!(+p.total_slots > 0) || (+p.slots_left || 0) > 0));
  return live.find((p) => p.master_id === master.id) || live[0] || null;
};

/* Какие окна дня идут со скидкой: время → процент. Нужно и сторис
   (подписать скидку прямо к времени), и кабинету. */
const slotDiscountsFor = async (masterIds, date) => {
  const ids = (Array.isArray(masterIds) ? masterIds : [masterIds]).filter(Boolean);
  if (!ids.length) return {};
  const { data } = await db.from("promos").select("slot_time, discount_pct, total_slots, slots_left")
    .in("master_id", ids).eq("slot_date", date).eq("is_active", true);
  const out = {};
  for (const p of data || []) {
    if (+p.total_slots > 0 && !(+p.slots_left > 0)) continue;
    const t = String(p.slot_time).slice(0, 5);
    out[t] = Math.max(out[t] || 0, +p.discount_pct || 0);
  }
  return out;
};

/* Акция на окно. Отличается от обычной тем, что привязана не к услуге,
   а к одному времени: «сегодня в 16:00 минус 20%». Ищем точным
   совпадением мастера, даты и времени — скидка сгорает вместе с окном,
   отдельного срока ей не нужно. Своя акция мастера важнее салонной. */
const slotPromoFor = async (master, date, time) => {
  const owners = [master.id, master.salon_id].filter(Boolean);
  const { data, error } = await db.from("promos").select("*")
    .in("master_id", owners).eq("is_active", true)
    .eq("slot_date", date).eq("slot_time", String(time).slice(0, 5) + ":00");
  if (error) { console.error("Акция на окно: запрос не выполнен —", error.message); return null; }
  const live = (data || []).filter((p) => !(+p.total_slots > 0) || (+p.slots_left || 0) > 0);
  return live.find((p) => p.master_id === master.id) || live[0] || null;
};

// Процент считается от цены мастера, фиксированная цена — как задана
const promoPriceFor = (base, p) => {
  if (!p) return null;
  if (p.discount_pct) return base > 0 ? Math.max(1, Math.round(base * (100 - p.discount_pct) / 100)) : null;
  return p.promo_price != null ? +p.promo_price : null;
};

/* Место по акции берём условным обновлением: «уменьши, если осталось
   столько, сколько я видел». Двое записавшихся на последнее место
   одновременно не получат его оба. */
const takePromoSlot = async (p) => {
  if (!(+p.total_slots > 0)) return true;                  // мест не ограничивали
  for (let i = 0; i < 3; i++) {
    const { data: cur, error } = await db.from("promos").select("slots_left").eq("id", p.id).maybeSingle();
    if (error) { console.error("Место по акции:", error.message); return false; }
    const left = +cur?.slots_left || 0;
    if (left <= 0) return false;
    const { data: won } = await db.from("promos")
      .update({ slots_left: left - 1 }).eq("id", p.id).eq("slots_left", left).select("id");
    if (won?.length) return true;
  }
  return false;
};
const returnPromoSlot = async (p) => {
  if (!(+p?.total_slots > 0)) return;
  for (let i = 0; i < 3; i++) {
    const { data: cur } = await db.from("promos").select("slots_left, total_slots").eq("id", p.id).maybeSingle();
    if (!cur) return;
    const left = +cur.slots_left || 0;
    if (left >= (+cur.total_slots || 0)) return;
    const { data: won } = await db.from("promos")
      .update({ slots_left: left + 1 }).eq("id", p.id).eq("slots_left", left).select("id");
    if (won?.length) return;
  }
};

app.post("/bookings", async (req, res) => {
  try {
    const b = req.body || {};
    const tgId = readSession(b.token);
    if (!tgId) return res.status(401).json({ error: "not_authorized" });

    const masterId = b.master_id;
    const date     = String(b.booked_date || "");
    const time     = String(b.booked_time || "").slice(0, 5);
    if (!masterId || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
      return res.status(400).json({ error: "bad_request" });
    }
    const todayIso = new Date().toLocaleString("sv-SE", { timeZone: "Europe/Minsk" }).slice(0, 10);
    if (date < todayIso) return res.status(400).json({ error: "past_date" });

    const { data: master } = await db.from("masters")
      .select("id, name, kind, salon_id, telegram_user_id, is_active, works_from, works_until, address_id, location")
      .eq("id", masterId).single();
    if (!master || master.is_active === false) return res.status(404).json({ error: "master_not_found" });
    if (master.works_until && master.works_until < date) return res.status(409).json({ error: "master_left" });
    if (master.works_from  && master.works_from  > date) return res.status(409).json({ error: "master_not_started" });

    // Кто просит: сам мастер/салон заводит запись рукой или клиент себе
    const { data: ownerRows } = await db.from("masters").select("id, kind, salon_id").eq("telegram_user_id", tgId);
    const owners = ownerRows || [];
    /* Важно: «администратор» — это не про личность, а про то, откуда пришла
       запись. Мастер может записаться сам к себе как обычный клиент, и такая
       запись обязана ждать подтверждения. Раньше она подтверждалась сама,
       потому что telegram совпадал с владельцем профиля мастера. */
    const asClient = b.as === "client";
    const isAdmin = !asClient && owners.some(o =>
      o.id === masterId ||                                        // сам мастер
      (o.kind === "salon" && master.salon_id === o.id) ||         // директор салона
      (o.salon_id && master.salon_id === o.salon_id)              // коллега по салону
    );

    /* Записаться можно не позже чем за час: мастеру нужно время доехать.
       Администратора и самого мастера это не касается — они ставят записи
       вручную, в том числе «на сейчас». */
    if (!isAdmin) {
      const left = minutesUntil(date, time);
      if (left < BOOK_LEAD_MIN) {
        return res.status(409).json({ error: "too_soon", lead_min: BOOK_LEAD_MIN });
      }
    }

    // Служебная блокировка времени — без услуги и клиента
    const isBlock = !!b.block;
    let svc = null;
    if (!isBlock) {
      const { data: svcRow } = await db.from("services")
        .select("name, price, duration_min").eq("master_id", masterId)
        .eq("name", String(b.service_name || "")).eq("is_active", true).limit(1);
      svc = (svcRow || [])[0] || null;
      if (!svc) return res.status(400).json({ error: "service_not_found" });
    }
    // Цена и длительность — из базы, не из запроса
    const dur   = isBlock ? Math.max(15, Math.min(600, +b.duration_min || 60)) : (+svc.duration_min || 60);
    let price   = isBlock ? 0 : (+svc.price || 0);

    // Рабочие часы мастера в этот день
    const jsDay = new Date(date + "T12:00:00").getDay();
    const dow   = jsDay === 0 ? 6 : jsDay - 1;
    const { data: schedRows } = await db.from("master_schedule")
      .select("is_working, start_time, end_time").eq("master_id", masterId).eq("day_of_week", dow).limit(1);
    const sch = (schedRows || [])[0];
    const start = toMinutes(time);
    if (!isAdmin) {                       // администратор может ставить и вне смены
      if (sch && sch.is_working === false) return res.status(409).json({ error: "day_off" });
      const from = toMinutes(sch?.start_time || "09:00"), to = toMinutes(sch?.end_time || "18:00");
      if (start < from || start + dur > to) return res.status(409).json({ error: "outside_hours" });
    }

    // Не занято ли
    const { data: busy } = await db.from("bookings")
      .select("booked_time, duration_min").eq("master_id", masterId).eq("booked_date", date)
      .not("status", "in", "(cancelled,declined)");
    const clash = (busy || []).some(x => {
      const s2 = toMinutes((x.booked_time || "").slice(0, 5)), d2 = +x.duration_min || 60;
      return s2 < start + dur && s2 + d2 > start;
    });
    // Служебную блокировку (перерыв, выходной) администратор ставит и поверх
    // занятого времени — он знает, что делает. Клиентскую запись — никогда.
    if (clash && !(isBlock && isAdmin)) return res.status(409).json({ error: "slot_taken" });

    /* Блокировка идемпотентна: «Выходной» на это время уже стоит — второй
       не нужен. Раньше это проверял браузер, вычитывая client_name чужих
       записей; теперь проверяем здесь, и права на это поле браузеру не нужны. */
    if (isBlock) {
      const { data: already } = await db.from("bookings")
        .select("id").eq("master_id", masterId).eq("booked_date", date)
        .eq("booked_time", time + ":00").like("client_name", "🔒%").limit(1);
      if ((already || []).length) {
        return res.json({ ok: true, duplicate: true, booking: { id: already[0].id } });
      }
    }

    /* Где состоится визит. Берём с сервера, а не из запроса: клиент
       может прислать любую строку, а в записи должен оказаться тот
       адрес, который салон действительно указал. Текст сохраняем
       рядом с идентификатором — салон потом переименует точку, а в
       истории и в старых сообщениях должно остаться то место, куда
       человек ездил. */
    let addressId = null, addressText = null, addressLat = null, addressLng = null;
    try {
      if (master.salon_id) {
        const { data: sal } = await db.from("masters")
          .select("addresses, location").eq("id", master.salon_id).maybeSingle();
        const list = Array.isArray(sal?.addresses) ? sal.addresses : [];
        const pick = (master.address_id && list.find((a) => a.id === master.address_id)) || list[0] || null;
        addressId = pick?.id || null;
        addressText = pick?.address || sal?.location || null;
        addressLat = pick?.lat ?? null; addressLng = pick?.lng ?? null;
      } else {
        addressText = master.location || null;      // соло-мастер: его собственный адрес
      }
    } catch (e) { console.warn("Адрес записи:", e.message); }

    // Клиент: сам записывающийся или тот, кого вписал администратор
    let clientName, clientTg = null;
    if (isBlock) {
      clientName = "\uD83D\uDD12 " + (String(b.client_name || "Перерыв").slice(0, 60));
    } else if (isAdmin && b.client_name) {
      clientName = String(b.client_name).slice(0, 80);
    } else {
      const { data: cl } = await db.from("clients").select("name").eq("telegram_user_id", tgId).single();
      clientName = cl?.name || "Клиент";
      clientTg = tgId;
      const { data: bl } = await db.from("master_blacklist").select("id")
        .eq("master_id", masterId).eq("client_telegram_id", tgId).limit(1);
      if ((bl || []).length) return res.status(403).json({ error: "blacklisted" });
    }

    /* Цена по акции. Раньше акция жила только в интерфейсе: клиент видел
       75 вместо 90, а в запись уходило 90, и мастер ждал полную цену. Так
       прошли три записи к Анне Ковальски по «Back to school» 3 сентября.
       Теперь цену считает сервер — по тем же правилам, что показывает
       приложение: акция действует сегодня по Минску и места не кончились.
       Стоит после всех проверок: отказ ниже по коду не должен съесть место. */
    let promo = null;
    if (!isBlock) {
      /* Акция на окно конкретнее акции на услугу: мастер вешает её
         именно на это время, чтобы его забрали. Если есть обе —
         действует та, что на окно. */
      promo = (await slotPromoFor(master, date, time))
           || (await activePromoFor(master, svc.name, todayIso));
      const pp = promoPriceFor(price, promo);
      if (pp != null && pp < price && await takePromoSlot(promo)) price = pp;
      else promo = null;
    }

    const row = {
      master_id: masterId, master_name: master.name || null,
      salon_id: b.salon_id || master.salon_id || null,
      booked_date: date, booked_time: time + ":00", duration_min: dur,
      service_name: isBlock ? (b.service_name || "Перерыв") : svc.name,
      total_price: price,
      /* Скидку запоминаем в самой записи: акция на окно сгорает вместе
         с окном, и задним числом её уже не восстановить. */
      orig_price: promo ? (+svc.price || 0) : null,
      promo_pct:  promo
        ? (+promo.discount_pct || ((+svc.price || 0) > 0
            ? Math.round((1 - price / (+svc.price || 1)) * 100) : 0))
        : null,
      address_id: addressId, address: addressText,
      address_lat: addressLat, address_lng: addressLng,
      client_name: clientName, client_telegram_id: clientTg,
      client_notes: b.client_notes ? String(b.client_notes).slice(0, 1000) : null,
      client_photo_urls: Array.isArray(b.client_photo_urls) ? b.client_photo_urls.slice(0, 6) : null,
      // Перенос прежней записи: бот напишет мастеру одно сообщение
      // «перенос», а не «новая запись» следом за «переносом»
      reschedule_of: b.reschedule_of || null,
      // Запись от администратора не нуждается в подтверждении — он её и завёл
      status: isAdmin ? "confirmed" : "pending",
    };
    const { data: created, error } = await db.from("bookings").insert(row).select().single();
    if (error) {
      console.error("booking insert:", error.message);
      if (promo) await returnPromoSlot(promo);         // место по акции не должно пропасть зря
      return res.status(500).json({ error: "insert_failed" });
    }

    console.log(`📝 Запись ${created.id} создана через бота (${isAdmin ? "администратор" : "клиент"})` +
      (promo ? ` по акции «${promo.title || promo.service_name}»: ${created.total_price} BYN вместо ${+svc.price || 0}` : ""));
    // Номер здесь не просим: человек только что отправил запись и ждёт
    // ответа мастера. Просьба уходит после подтверждения — см. askPhoneOnce.
    res.json({ ok: true, booking: created });
  } catch (e) {
    console.error("POST /bookings:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /bookings/cancel { token, booking_id } — отменить может только владелец
app.post("/bookings/cancel", async (req, res) => {
  try {
    const { token, booking_id, reason } = req.body || {};
    const tgId = readSession(token);
    if (!tgId) return res.status(401).json({ error: "not_authorized" });

    const { data: bk } = await db.from("bookings").select("*").eq("id", booking_id).single();
    if (!bk) return res.status(404).json({ error: "not_found" });
    // Уже не живая запись: отменять нечего, а смена статуса разослала бы ложные уведомления
    if (bk.status === "cancelled" || bk.status === "declined" || bk.status === "completed") {
      return res.json({ ok: true, booking: bk });
    }

    const { data: ownerRows } = await db.from("masters").select("id, kind, salon_id").eq("telegram_user_id", tgId);
    const owners = ownerRows || [];
    const isOwnerSide = owners.some(o => o.id === bk.master_id ||
      (o.kind === "salon" && o.id === bk.salon_id) || (o.salon_id && o.salon_id === bk.salon_id));
    const isClient = bk.client_telegram_id && String(bk.client_telegram_id) === tgId;
    if (!isClient && !isOwnerSide) return res.status(403).json({ error: "forbidden" });

    /* Клиент не отменяет за два часа до визита: окно уже не продать.
       Мастера и салона это не касается — форс-мажор бывает у всех, но
       решение остаётся за той стороной, которая теряет деньги. */
    // Неподтверждённую запись мастер за клиентом не держит — отменить можно всегда
    if (isClient && !isOwnerSide && bk.status !== "pending") {
      const left = minutesUntil(bk.booked_date, bk.booked_time);
      if (left < CHANGE_CUTOFF_MIN) {
        return res.status(409).json({
          error: "too_late_to_cancel", cutoff_min: CHANGE_CUTOFF_MIN, minutes_left: left,
        });
      }
    }

    const cancelReason = isClient
      ? `client:${String(reason || "не указана").slice(0, 200)}`
      : `master:${String(reason || "salon").slice(0, 200)}`;
    const { data: upd, error } = await db.from("bookings")
      .update({ status: "cancelled", cancel_reason: cancelReason }).eq("id", booking_id).select().single();
    if (error) return res.status(500).json({ error: "update_failed" });
    res.json({ ok: true, booking: upd });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ════════════════════════════════════════════════════════════
   ОТПРАВКА КЛИЕНТАМ — только своим и только нашим текстом
   ════════════════════════════════════════════════════════════
   Кому писать и что писать, решает сервер. Из запроса берём номера
   записей — и то лишь как заявку: оставляем те, что принадлежат
   кабинету этой сессии, остальные молча отбрасываем. Telegram id
   клиента в запрос не попадает вовсе, его находим по записи.

   Связь «моя запись» — та же, что при отмене (/bookings/cancel):
   свой кабинет, свой салон или салон, в котором мастер работает.   */
const ownedCabinets = async (tgId) => {
  const { data } = await db.from("masters").select("id, kind, salon_id").eq("telegram_user_id", tgId);
  return data || [];
};
const ownsBooking = (owners, b) => owners.some((o) =>
  o.id === b.master_id ||
  (o.kind === "salon" && o.id === b.salon_id) ||
  (o.salon_id && o.salon_id === b.salon_id));

// ── POST /notify/cancelled ─────────────────────────────────
// Форс-мажор: мастер снял записи за период и предупреждает клиентов.
app.post("/notify/cancelled", async (req, res) => {
  try {
    const { token, booking_ids } = req.body || {};
    const tgId = readSession(token);
    if (!tgId) return res.status(401).json({ error: "not_authorized" });

    const ids = [...new Set((Array.isArray(booking_ids) ? booking_ids : [])
      .filter((v) => typeof v === "string" && v))].slice(0, 200);
    if (!ids.length) return res.status(400).json({ error: "bad_request" });

    const owners = await ownedCabinets(tgId);
    if (!owners.length) return res.status(403).json({ error: "forbidden" });

    const { data: rows, error } = await db.from("bookings")
      .select("id, client_telegram_id, service_name, booked_date, booked_time, master_id, salon_id")
      .in("id", ids);
    if (error) return res.status(500).json({ error: "lookup_failed" });

    const mine = (rows || []).filter((b) => ownsBooking(owners, b));
    if (mine.length !== (rows || []).length) {
      console.warn(`🚫 /notify/cancelled: сессия ${tgId} просила чужие записи — отброшено ${(rows || []).length - mine.length}`);
    }

    /* Название услуги пишет сам мастер, а сообщение уходит с parse_mode HTML.
       Без экранирования «<» из названия превратился бы в разметку — и мастер
       мог бы вклеить клиенту в письмо свою ссылку. Экранируем. */
    let sent = 0;
    for (const b of mine) {
      if (!b.client_telegram_id) continue;
      const link = `https://t.me/UspotTG_bot/Uspot_BY?startapp=m${encodeURIComponent(b.master_id)}`;
      const msg = await send(b.client_telegram_id,
        `😔 К сожалению, у Мастера произошла накладка и он не может принять вас в это время.\n\n` +
        `💇 ${esc(b.service_name || "Услуга")}\n` +
        `📆 ${dateRu(b.booked_date)}, ${timeShort(b.booked_time)}\n\n` +
        `Вы можете выбрать другое удобное время 👇\n` +
        `<a href="${link}">📅 Выбрать новое время</a>`,
        [], { booking_id: b.id, kind: "force_majeure", audience: "client" });
      if (msg) sent++;
    }
    res.json({ ok: true, sent, total: mine.length });
  } catch (e) {
    console.error("/notify/cancelled:", e.message);
    res.status(500).json({ error: e.message });
  }
});

/* ════════════════════════════════════════════════════════════
   ЛИЧНЫЕ ДАННЫЕ — читает бот, а не браузер
   ════════════════════════════════════════════════════════════
   Публикуемый ключ лежит в index.html: его видит любой, кто откроет
   исходник страницы. Пока имена, телефоны и telegram id клиентов
   отдавала сама база, выгрузить их мог кто угодно одной строкой curl
   (проверено 20 октября 2026: 149 записей и 26 клиентов целиком).

   Теперь эти поля отдаёт только бот и только тому, чья подпись сессии
   это подтверждает: клиенту — его записи, кабинету — записи своих
   мастеров. Безличная часть расписания (дата, время, длительность,
   статус) осталась в базе: без неё клиент не увидел бы свободные окна,
   а личного в ней нет — права там урезаны по столбцам (патч v28).

   Токен в адресную строку не кладём: он попал бы в журналы Railway и
   в историю браузера. Поэтому все ручки ниже — POST с телом.        */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BK_STATUSES = ["pending", "confirmed", "completed", "cancelled", "declined"];

const sessionOf = (req) => readSession(req.body?.token || req.get("x-uspot-session"));

// Личность обязательна. Отдельной функцией, чтобы ни одна ручка не
// могла «забыть» проверку и при этом выглядеть как остальные.
const needSession = (req, res) => {
  const tgId = sessionOf(req);
  if (!tgId) { res.status(401).json({ error: "not_authorized" }); return null; }
  return tgId;
};

const cleanList = (v, re, max = 60) => [...new Set((Array.isArray(v) ? v : [])
  .filter((x) => typeof x === "string" && x && (!re || re.test(x))))].slice(0, max);

/* Чьи записи и карточки видит эта сессия: свои профили, мастера своих
   салонов и коллеги по салону. Считаем один раз на запрос — на этом
   множестве стоит вся проверка «своё/чужое», поэтому id из запроса мы
   не доверяем, а пересекаем с ним. */
const visibleMasters = async (owners) => {
  const ids = new Set(owners.map((o) => o.id));
  const salonIds = [...new Set(owners
    .flatMap((o) => [o.kind === "salon" ? o.id : null, o.salon_id])
    .filter(Boolean))];
  if (salonIds.length) {
    const { data } = await db.from("masters").select("id").in("salon_id", salonIds);
    (data || []).forEach((m) => ids.add(m.id));
  }
  return ids;
};

// Кабинет этой сессии или отказ. Возвращает null, ответ уже отправлен.
const needCabinet = async (req, res) => {
  const tgId = needSession(req, res);
  if (!tgId) return null;
  const owners = await ownedCabinets(tgId);
  if (!owners.length) { res.status(403).json({ error: "forbidden" }); return null; }
  return { tgId, owners, visible: await visibleMasters(owners) };
};

// ── POST /cabinet/bookings ────────────────────────────────
// Записи своих мастеров: кабинет мастера, салона, администратора.
// master_ids из запроса — это просьба, а не право: оставляем только те,
// что принадлежат этой сессии.
app.post("/cabinet/bookings", async (req, res) => {
  try {
    const c = await needCabinet(req, res); if (!c) return;
    const b = req.body || {};
    const asked = cleanList(b.master_ids, UUID_RE);
    if (!asked.length) return res.status(400).json({ error: "bad_request" });
    const mine = asked.filter((id) => c.visible.has(id));
    if (mine.length !== asked.length) {
      console.warn(`🚫 /cabinet/bookings: сессия ${c.tgId} просила чужие кабинеты — отброшено ${asked.length - mine.length}`);
    }
    if (!mine.length) return res.json({ ok: true, rows: [] });

    let q = db.from("bookings").select("*").in("master_id", mine);
    if (DATE_RE.test(b.date  || "")) q = q.eq("booked_date", b.date);
    if (DATE_RE.test(b.from  || "")) q = q.gte("booked_date", b.from);
    if (DATE_RE.test(b.to    || "")) q = q.lte("booked_date", b.to);
    if (DATE_RE.test(b.after || "")) q = q.gt("booked_date", b.after);
    const inSt  = cleanList(b.status_in, null, 8).filter((s) => BK_STATUSES.includes(s));
    const notSt = cleanList(b.status_not_in, null, 8).filter((s) => BK_STATUSES.includes(s));
    if (inSt.length)  q = q.in("status", inSt);
    if (notSt.length) q = q.not("status", "in", `(${notSt.join(",")})`);
    // Карточка клиента: история одного человека у этого кабинета
    if (b.client_tg) q = q.eq("client_telegram_id", String(b.client_tg).slice(0, 32));
    else if (b.client_name) q = q.eq("client_name", String(b.client_name).slice(0, 120));
    /* Порядок дней и порядок времени внутри дня задаются отдельно: в
       истории дни идут от новых к старым, а визиты внутри дня — с утра. */
    const asc  = b.order !== "desc";
    const tasc = b.time_order ? b.time_order !== "desc" : asc;
    q = q.order("booked_date", { ascending: asc }).order("booked_time", { ascending: tasc })
         .limit(Math.min(Math.max(+b.limit || 500, 1), 1000));

    const { data, error } = await q;
    if (error) { console.error("/cabinet/bookings:", error.message); return res.status(500).json({ error: "lookup_failed" }); }
    /* Клиент мог отказаться передавать свои данные мастеру — тогда кабинет
       видит время и услугу, но не имя и телефон. */
    const rows = data || [];
    const masked = await maskedClients(rows.map((r) => r.client_telegram_id));
    res.json({ ok: true, rows: rows.map((r) => (masked.has(String(r.client_telegram_id)) ? maskBooking(r) : r)) });
  } catch (e) {
    console.error("/cabinet/bookings:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /client/bookings ─────────────────────────────────
// Свои записи клиента. Telegram id берём из подписи, из запроса — никогда.
app.post("/client/bookings", async (req, res) => {
  try {
    const tgId = needSession(req, res); if (!tgId) return;
    const b = req.body || {};
    const asc = b.order !== "desc";
    const { data, error } = await db.from("bookings").select("*")
      .eq("client_telegram_id", String(tgId))
      .order("booked_date", { ascending: asc }).order("booked_time", { ascending: asc })
      .limit(Math.min(Math.max(+b.limit || 200, 1), 500));
    if (error) { console.error("/client/bookings:", error.message); return res.status(500).json({ error: "lookup_failed" }); }
    res.json({ ok: true, rows: data || [] });
  } catch (e) {
    console.error("/client/bookings:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /booking ─────────────────────────────────────────
// Одна запись целиком — своему клиенту или своему кабинету.
app.post("/booking", async (req, res) => {
  try {
    const tgId = needSession(req, res); if (!tgId) return;
    const id = String(req.body?.id || "");
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "bad_request" });
    const { data: row, error } = await db.from("bookings").select("*").eq("id", id).maybeSingle();
    if (error) { console.error("/booking:", error.message); return res.status(500).json({ error: "lookup_failed" }); }
    if (!row) return res.json({ ok: true, row: null });
    if (String(row.client_telegram_id || "") === String(tgId)) return res.json({ ok: true, row });
    const owners = await ownedCabinets(tgId);
    const visible = await visibleMasters(owners);
    if (visible.has(row.master_id) || ownsBooking(owners, row)) {
      const masked = await maskedClients([row.client_telegram_id]);
      return res.json({ ok: true, row: masked.has(String(row.client_telegram_id)) ? maskBooking(row) : row });
    }
    console.warn(`🚫 /booking: сессия ${tgId} просила чужую запись ${id}`);
    res.status(403).json({ error: "forbidden" });
  } catch (e) {
    console.error("/booking:", e.message);
    res.status(500).json({ error: e.message });
  }
});

/* ── Заметки о клиенте ────────────────────────────────────
   Самое чувствительное, что есть в базе: аллергии и предпочтения.
   Владелец карточки — мастер или салон (обе сущности живут в masters),
   поэтому owner_id обязан быть кабинетом этой сессии.               */
const noteKey = (q, b) => (b.client_tg
  ? q.eq("client_tg", String(b.client_tg).slice(0, 32))
  : q.eq("client_name", String(b.client_name || "").slice(0, 120)));

app.post("/client/note", async (req, res) => {
  try {
    const c = await needCabinet(req, res); if (!c) return;
    const b = req.body || {};
    if (!UUID_RE.test(String(b.owner_id || "")) || !c.visible.has(b.owner_id)) {
      return res.status(403).json({ error: "forbidden" });
    }
    if (!b.client_tg && !b.client_name) return res.status(400).json({ error: "bad_request" });
    /* Столбцы перечислены поимённо, без allergies: пока патч v29 не удалил
       его из таблицы, старые значения не должны уезжать в приложение. */
    const { data, error } = await noteKey(
      db.from("client_notes").select("id, owner_id, client_tg, client_name, note, preferences, created_at, updated_at")
        .eq("owner_id", b.owner_id).limit(1), b);
    if (error) { console.error("/client/note:", error.message); return res.status(500).json({ error: "lookup_failed" }); }
    res.json({ ok: true, row: (data || [])[0] || null });
  } catch (e) {
    console.error("/client/note:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post("/client/note/save", async (req, res) => {
  try {
    const c = await needCabinet(req, res); if (!c) return;
    const b = req.body || {};
    if (!UUID_RE.test(String(b.owner_id || "")) || !c.visible.has(b.owner_id)) {
      return res.status(403).json({ error: "forbidden" });
    }
    if (!b.client_tg && !b.client_name) return res.status(400).json({ error: "bad_request" });
    const text = (v) => { const s = String(v == null ? "" : v).trim().slice(0, 2000); return s || null; };
    const row = {
      owner_id: b.owner_id,
      client_tg: b.client_tg ? String(b.client_tg).slice(0, 32) : null,
      client_name: b.client_tg ? null : String(b.client_name || "").slice(0, 120),
      /* Поля allergies здесь нет намеренно: сведения о здоровье — специальные
         персональные данные (ст. 1 Закона № 99-З), обрабатывать их без согласия
         субъекта запрещено (ст. 8 п. 1), а заметку пишет мастер о клиенте.
         Если старый фронт всё-таки пришлёт allergies — молча игнорируем. */
      note: text(b.note), preferences: text(b.preferences),
      updated_at: new Date().toISOString(),
    };
    /* Пара «владелец + клиент» уникальна: сначала ищем строку, потом
       дописываем. Так второй администратор или двойной тап не упираются
       в 23505, а просто обновляют одну и ту же карточку. */
    const { data: ex } = await noteKey(
      db.from("client_notes").select("id").eq("owner_id", b.owner_id).limit(1), b);
    let out = null, err = null;
    if (ex && ex[0]) {
      const r = await db.from("client_notes").update(row).eq("id", ex[0].id).select("id, owner_id, client_tg, client_name, note, preferences, created_at, updated_at").maybeSingle();
      out = r.data; err = r.error;
    } else {
      const r = await db.from("client_notes").insert(row).select("id, owner_id, client_tg, client_name, note, preferences, created_at, updated_at").maybeSingle();
      out = r.data; err = r.error;
      if (err && err.code === "23505") {
        const { data: again } = await noteKey(
          db.from("client_notes").select("id").eq("owner_id", b.owner_id).limit(1), b);
        if (again && again[0]) {
          const r2 = await db.from("client_notes").update(row).eq("id", again[0].id).select("id, owner_id, client_tg, client_name, note, preferences, created_at, updated_at").maybeSingle();
          out = r2.data; err = r2.error;
        }
      }
    }
    if (err) { console.error("/client/note/save:", err.message); return res.status(500).json({ error: "save_failed" }); }
    res.json({ ok: true, row: out });
  } catch (e) {
    console.error("/client/note/save:", e.message);
    res.status(500).json({ error: e.message });
  }
});

/* ── Оценки клиента ───────────────────────────────────────
   Средняя оценка клиента — для мастера подсказка, для клиента чужое
   мнение о нём: отдаём только кабинету. Ставит оценку тоже кабинет. */
app.post("/client/rating", async (req, res) => {
  try {
    const c = await needCabinet(req, res); if (!c) return;
    const tg = String(req.body?.client_tg || "").slice(0, 32);
    if (!tg) return res.status(400).json({ error: "bad_request" });
    const { data, error } = await db.from("client_ratings").select("rating").eq("client_telegram_id", tg);
    if (error) { console.error("/client/rating:", error.message); return res.status(500).json({ error: "lookup_failed" }); }
    const rows = data || [];
    const avg = rows.length ? rows.reduce((s, r) => s + (+r.rating || 0), 0) / rows.length : null;
    res.json({ ok: true, count: rows.length, avg: avg === null ? null : Math.round(avg * 10) / 10 });
  } catch (e) {
    console.error("/client/rating:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post("/client/rating/add", async (req, res) => {
  try {
    const c = await needCabinet(req, res); if (!c) return;
    const b = req.body || {};
    const tg = String(b.client_tg || "").slice(0, 32);
    const rating = Math.round(+b.rating || 0);
    if (!tg || rating < 1 || rating > 5) return res.status(400).json({ error: "bad_request" });
    if (!UUID_RE.test(String(b.master_id || "")) || !c.visible.has(b.master_id)) {
      return res.status(403).json({ error: "forbidden" });
    }
    const bookingId = UUID_RE.test(String(b.booking_id || "")) ? b.booking_id : null;
    const { error } = await db.from("client_ratings").insert({
      master_id: b.master_id, client_telegram_id: tg, booking_id: bookingId, rating });
    if (error) { console.error("/client/rating/add:", error.message); return res.status(500).json({ error: "save_failed" }); }
    res.json({ ok: true });
  } catch (e) {
    console.error("/client/rating/add:", e.message);
    res.status(500).json({ error: e.message });
  }
});

/* ── Чёрный список ───────────────────────────────────────
   Список видит только его хозяин: там имена и telegram id людей.
   Клиенту о себе отвечаем да/нет — и только про себя.             */
app.post("/blacklist/list", async (req, res) => {
  try {
    const c = await needCabinet(req, res); if (!c) return;
    const id = String(req.body?.master_id || "");
    if (!UUID_RE.test(id) || !c.visible.has(id)) return res.status(403).json({ error: "forbidden" });
    const { data, error } = await db.from("master_blacklist").select("*")
      .eq("master_id", id).order("created_at", { ascending: false });
    if (error) { console.error("/blacklist/list:", error.message); return res.status(500).json({ error: "lookup_failed" }); }
    res.json({ ok: true, rows: data || [] });
  } catch (e) {
    console.error("/blacklist/list:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post("/blacklist/check", async (req, res) => {
  try {
    const tgId = needSession(req, res); if (!tgId) return;
    const id = String(req.body?.master_id || "");
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "bad_request" });
    const { data, error } = await db.from("master_blacklist").select("id")
      .eq("master_id", id).eq("client_telegram_id", String(tgId)).limit(1);
    if (error) { console.error("/blacklist/check:", error.message); return res.status(500).json({ error: "lookup_failed" }); }
    res.json({ ok: true, blacklisted: !!(data || []).length });
  } catch (e) {
    console.error("/blacklist/check:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post("/blacklist/add", async (req, res) => {
  try {
    const c = await needCabinet(req, res); if (!c) return;
    const b = req.body || {};
    const tg = String(b.client_tg || "").slice(0, 32);
    if (!UUID_RE.test(String(b.master_id || "")) || !c.visible.has(b.master_id)) {
      return res.status(403).json({ error: "forbidden" });
    }
    if (!tg) return res.status(400).json({ error: "bad_request" });
    const { error } = await db.from("master_blacklist").upsert({
      master_id: b.master_id, client_telegram_id: tg,
      client_name: String(b.client_name || "Клиент").slice(0, 120),
    }, { onConflict: "master_id,client_telegram_id" });
    if (error) { console.error("/blacklist/add:", error.message); return res.status(500).json({ error: "save_failed" }); }
    res.json({ ok: true });
  } catch (e) {
    console.error("/blacklist/add:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post("/blacklist/remove", async (req, res) => {
  try {
    const c = await needCabinet(req, res); if (!c) return;
    const id = String(req.body?.id || "");
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "bad_request" });
    const { data: row } = await db.from("master_blacklist").select("id, master_id").eq("id", id).maybeSingle();
    if (!row) return res.json({ ok: true });
    if (!c.visible.has(row.master_id)) {
      console.warn(`🚫 /blacklist/remove: сессия ${c.tgId} просила чужую строку ${id}`);
      return res.status(403).json({ error: "forbidden" });
    }
    const { error } = await db.from("master_blacklist").delete().eq("id", id);
    if (error) { console.error("/blacklist/remove:", error.message); return res.status(500).json({ error: "save_failed" }); }
    res.json({ ok: true });
  } catch (e) {
    console.error("/blacklist/remove:", e.message);
    res.status(500).json({ error: e.message });
  }
});

/* ── Согласия по целям ───────────────────────────────────
   Пояснения НЦЗПД к форме согласия: общее согласие на все цели сразу не
   допускается, по каждой цели — отдельно, и человек должен иметь
   возможность согласиться с одной и отказать в другой. Пункт 7 статьи 5
   кладёт на оператора обязанность доказать, что согласие было, поэтому
   храним не только «да/нет», но и дату и версию показанного текста.

   Срок задан критерием, а не датой: «до отзыва согласия» НЦЗПД прямо не
   допускает. Критерий привязан к последней записи — пока человек
   пользуется сервисом, согласие живёт; перестал — истекает само.        */
/* Поднята 29.10.2026 вместе с экраном: сам текст не менялся, но кнопка
   под ним собирала отказ под словом «Принять». Новая версия отделяет
   ответы, данные осознанно, от собранных прежним экраном. */
const CONSENT_TEXT_VERSION = "2026-10-29";
const CONSENT_PURPOSES = {
  share_with_master: { months: 36, rule: "3 года с даты последней записи" },
  survey:            { months: 12, rule: "1 год с даты последней записи" },
  promo:             { months: 12, rule: "1 год с даты последней записи" },
};

// Дата последней записи клиента — от неё считается срок каждого согласия
const lastBookingAt = async (tgId) => {
  const { data } = await db.from("bookings").select("created_at")
    .eq("client_telegram_id", String(tgId)).order("created_at", { ascending: false }).limit(1);
  return data?.[0]?.created_at ? new Date(data[0].created_at).getTime() : null;
};

const consentExpiry = (months, lastMs, grantedMs) => {
  const base = lastMs || grantedMs;
  if (!base) return null;
  const d = new Date(base);
  d.setMonth(d.getMonth() + months);
  return d.getTime();
};

/* Действует ли согласие сейчас. Истёкшее согласие — это не согласие:
   иначе срок, который мы показали человеку, ничего не значил бы. */
const consentsOf = async (tgId) => {
  const { data } = await db.from("client_consents").select("*").eq("client_tg", String(tgId));
  const lastMs = await lastBookingAt(tgId);
  const out = {};
  for (const [purpose, cfg] of Object.entries(CONSENT_PURPOSES)) {
    const row = (data || []).find((r) => r.purpose === purpose);
    const grantedMs = row?.granted_at ? new Date(row.granted_at).getTime() : null;
    const expires = row?.granted ? consentExpiry(cfg.months, lastMs, grantedMs) : null;
    out[purpose] = {
      asked: !!row,
      granted: !!row?.granted && (!expires || expires > Date.now()),
      granted_at: row?.granted_at || null,
      revoked_at: row?.revoked_at || null,
      expires_at: expires ? new Date(expires).toISOString() : null,
      term_rule: cfg.rule,
    };
  }
  return out;
};

// POST /client/consents — что человек уже решил
app.post("/client/consents", async (req, res) => {
  try {
    const tgId = needSession(req, res); if (!tgId) return;
    res.json({ ok: true, version: CONSENT_TEXT_VERSION, consents: await consentsOf(tgId) });
  } catch (e) {
    console.error("/client/consents:", e.message);
    res.status(500).json({ error: e.message });
  }
});

/* POST /client/consents/save — ответ с экрана согласий.
   Принимаем только известные цели: лишнее в теле запроса игнорируем,
   чтобы нельзя было завести «согласие» на то, чего мы не показывали. */
app.post("/client/consents/save", async (req, res) => {
  try {
    const tgId = needSession(req, res); if (!tgId) return;
    const asked = req.body?.consents;
    if (!asked || typeof asked !== "object") return res.status(400).json({ error: "bad_request" });
    const now = new Date().toISOString();
    const rows = [];
    for (const [purpose, cfg] of Object.entries(CONSENT_PURPOSES)) {
      if (!(purpose in asked)) continue;
      const granted = asked[purpose] === true;
      rows.push({
        client_tg: String(tgId), purpose, granted,
        granted_at: granted ? now : null,
        revoked_at: granted ? null : now,
        term_rule: cfg.rule, text_version: CONSENT_TEXT_VERSION, updated_at: now,
      });
    }
    if (!rows.length) return res.status(400).json({ error: "bad_request" });
    const { error } = await db.from("client_consents").upsert(rows, { onConflict: "client_tg,purpose" });
    if (error) { console.error("/client/consents/save:", error.message); return res.status(500).json({ error: "save_failed" }); }
    console.log(`📝 Согласия ${tgId}: ` + rows.map((r) => `${r.purpose}=${r.granted ? "да" : "нет"}`).join(", "));
    res.json({ ok: true, version: CONSENT_TEXT_VERSION, consents: await consentsOf(tgId) });
  } catch (e) {
    console.error("/client/consents/save:", e.message);
    res.status(500).json({ error: e.message });
  }
});

/* Кому из клиентов нельзя показывать имя и телефон мастеру.
   Отказ должен работать по-настоящему, а не лежать флажком в базе.
   Важно: отсутствие записи — это «ещё не спрашивали», а не отказ.
   Согласие не имеет обратной силы и в обратную сторону тоже: данные,
   собранные до появления экрана, мастер уже законно видит.            */
const maskedClients = async (tgIds) => {
  const ids = [...new Set(tgIds.filter(Boolean).map(String))];
  if (!ids.length) return new Set();
  const { data } = await db.from("client_consents").select("client_tg, granted, granted_at")
    .eq("purpose", "share_with_master").in("client_tg", ids);
  const masked = new Set();
  for (const r of data || []) {
    if (r.granted) continue;                       // согласился — показываем
    masked.add(String(r.client_tg));               // отказался или отозвал
  }
  return masked;
};

// Обезличиваем строку записи для кабинета, если клиент отказался от передачи
const maskBooking = (b) => ({
  ...b, client_name: "Клиент", client_telegram_id: null,
  client_notes: null, client_photo_urls: null, client_masked: true,
});

/* ── POST /client/erase ──────────────────────────────────
   Человек просит удалить свои данные. По статье 13 Закона № 99-З мы
   обязаны прекратить обработку и удалить данные, а если удалить
   технически нельзя — заблокировать, и в обоих случаях уведомить
   человека. Раньше кнопка в приложении слала три delete публичным
   ключом, RLS их молча не исполнял, и не удалялось ничего.

   Выбран путь обезличивания: по статье 1 это действия, после которых
   без дополнительной информации нельзя определить, чьи это данные.
   Обезличенные сведения персональными уже не являются, поэтому визит
   остаётся в истории мастера как выручка, но связь с человеком рвётся:
   имя, telegram id, пожелания, фотографии и привязка к его календарю
   стираются. Всё, что само по себе указывает на человека — профиль,
   заметки мастера о нём, оценки, строки чёрного списка, — удаляется.   */
const eraseClient = async (tgId, reason) => {
  const id = String(tgId);
  const done = {};
  const step = async (name, q) => { const { data, error } = await q;
    if (error) { console.error(`🧹 удаление (${reason}) ${name}:`, error.message); throw new Error(name); }
    done[name] = (data || []).length; };

  // 1. Записи обезличиваем — визит у мастера остаётся, человек из него уходит
  await step("bookings", db.from("bookings").update({
    client_name: "Клиент удалил данные", client_telegram_id: null, client_notes: null,
    client_photo_urls: null, client_gcal_event_id: null, client_gcal_calendar_id: null,
  }).eq("client_telegram_id", id).select("id"));

  // 2. То, что существует только как сведения о человеке, — удаляем
  await step("client_notes",     db.from("client_notes").delete().eq("client_tg", id).select("id"));
  await step("client_ratings",   db.from("client_ratings").delete().eq("client_telegram_id", id).select("id"));
  await step("master_blacklist", db.from("master_blacklist").delete().eq("client_telegram_id", id).select("id"));
  await step("client_consents",  db.from("client_consents").delete().eq("client_tg", id).select("client_tg"));

  /* 3. Отзывы остаются мастеру: это его репутация и публичная оценка
     услуги. Рвём только связь с автором. */
  await step("reviews", db.from("reviews").update({ client_telegram_id: null, client_name: "Клиент" })
    .eq("client_telegram_id", id).select("id"));

  // 4. В журнале доставки лежит telegram id — он тоже персональные данные
  await step("notification_log", db.from("notification_log").update({ chat_id: null })
    .eq("chat_id", id).select("id"));

  // 5. Профиль удаляем целиком
  await step("clients", db.from("clients").delete().eq("telegram_user_id", id).select("id"));

  return done;
};

/* Уведомление об исполнении — требование пункта 2 статьи 13. */
const eraseNotice = async (id) => {
  await send(id,
    `🧹 <b>Данные удалены</b>\n\n` +
    `Профиль, заметки и оценки о вас удалены, а прошедшие визиты обезличены — ` +
    `по ним больше нельзя понять, что они ваши. Мастер видит их как «Клиент удалил данные».\n\n` +
    `Согласие на обработку считается отозванным. Записаться снова можно в любой момент — ` +
    `это будет новая учётная запись.`,
    [], { kind: "erase", audience: "client" });
};

const eraseLog = (reason, done) => console.log(`🧹 Удаление (${reason}): записей обезличено ${done.bookings}, ` +
  `заметок ${done.client_notes}, оценок ${done.client_ratings}, строк ЧС ${done.master_blacklist}, ` +
  `отзывов отвязано ${done.reviews}, строк журнала ${done.notification_log}, профилей ${done.clients}`);

app.post("/client/erase", async (req, res) => {
  try {
    const tgId = needSession(req, res); if (!tgId) return;
    const done = await eraseClient(tgId, "заявление клиента");
    await eraseNotice(String(tgId));
    eraseLog("заявление клиента", done);
    res.json({ ok: true, done });
  } catch (e) {
    console.error("/client/erase:", e.message);
    res.status(500).json({ error: "erase_failed", step: e.message });
  }
});

/* ── Заявка на салон ─────────────────────────────────────
   В заявке телефон и имя заявителя. Отдаём только его собственную:
   telegram id берём из подписи, а не из запроса.                  */
app.post("/salon/application", async (req, res) => {
  try {
    const tgId = needSession(req, res); if (!tgId) return;
    const { data, error } = await db.from("salon_applications").select("*")
      .eq("telegram_user_id", String(tgId))
      .order("created_at", { ascending: false }).limit(1);
    if (error) { console.error("/salon/application:", error.message); return res.status(500).json({ error: "lookup_failed" }); }
    res.json({ ok: true, row: (data || [])[0] || null });
  } catch (e) {
    console.error("/salon/application:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post("/salon/application/new", async (req, res) => {
  try {
    const tgId = needSession(req, res); if (!tgId) return;
    const b = req.body || {};
    const salonName = String(b.salon_name || "").trim().slice(0, 120);
    const contact   = String(b.contact || "").trim().slice(0, 120);
    if (salonName.length < 2 || contact.length < 3) return res.status(400).json({ error: "bad_request" });
    const { data, error } = await db.from("salon_applications").insert({
      telegram_user_id: String(tgId),
      applicant_name: String(b.applicant_name || "").trim().slice(0, 120) || null,
      applicant_username: String(b.applicant_username || "").trim().slice(0, 60) || null,
      salon_name: salonName, contact,
    }).select().maybeSingle();
    if (error) { console.error("/salon/application/new:", error.message); return res.status(500).json({ error: "save_failed" }); }
    res.json({ ok: true, row: data || null });
  } catch (e) {
    console.error("/salon/application/new:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /broadcast ───────────────────────────────────────
// Рассылка по клиентам. Раньше проверка акционера срабатывала только
// если shareholder_id прислали — не прислал, и проверки не было вовсе;
// а прислать можно было чужой id. Теперь личность берём из сессии.
app.post("/broadcast", async (req, res) => {
  try {
    const { token, master_id, message } = req.body || {};
    const tgId = readSession(token);
    if (!tgId) return res.status(401).json({ error: "not_authorized" });

    const { data: sh } = await db.from("shareholders")
      .select("id").eq("telegram_id", String(tgId)).maybeSingle();
    if (!sh) return res.status(403).json({ error: "not_a_shareholder" });

    const text = String(message || "").trim().slice(0, 3500);   // предел Telegram — 4096
    if (!text) return res.status(400).json({ error: "Missing message" });

    let clientIds = [];
    try {
      let query = db.from("bookings").select("client_telegram_id").not("client_telegram_id", "is", null);
      if (master_id) {
        if (typeof master_id !== "string") return res.status(400).json({ error: "bad_master_id" });
        query = query.eq("master_id", master_id);
      }
      const { data } = await query;
      clientIds = [...new Set((data || []).map((r) => r.client_telegram_id).filter(Boolean))];
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }

    /* Рассылка — это реклама, а на неё нужно отдельное согласие. Пишем
       только тем, кто его дал и у кого оно не истекло. Молчание согласием
       не считается: нет ответа — нет рассылки. */
    const all = clientIds.length;
    const allowed = [];
    for (const chatId of clientIds) {
      const c = await consentsOf(chatId);
      if (c.promo.granted) allowed.push(chatId);
    }
    clientIds = allowed;
    console.log(`📣 Рассылка: акционер ${tgId} → ${clientIds.length} из ${all} клиент(ов) ` +
      `(остальные не давали согласия на акции)${master_id ? `, мастер ${master_id}` : ""}`);
    let sent = 0;
    for (const chatId of clientIds) {
      if (await send(chatId, text)) sent++;
    }
    res.json({ ok: true, sent, total: clientIds.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Телефон: просим один раз, после первой записи ───────────
// Номер не нужен для входа — он нужен салону, чтобы позвонить, если
// клиент не читает Telegram. Поэтому спрашиваем мягко и однократно.
// Спрашиваем, если номера нет и мы ещё не спрашивали. Привязка к «первой
// записи» была ошибкой: человек с историей записей и без номера не получил
// бы просьбу никогда. Отметку храним в базе, иначе перезапуск бота сбрасывал
// бы память и мы бы спрашивали снова у тех, кто уже отказался.
const phoneAsked = new Set();
const askPhoneOnce = async (tgId) => {
  if (phoneAsked.has(tgId)) return;
  const { data: cl } = await db.from("clients")
    .select("phone, phone_asked_at").eq("telegram_user_id", tgId).single();
  if (cl?.phone || cl?.phone_asked_at) { phoneAsked.add(tgId); return; }
  phoneAsked.add(tgId);
  const text =
    "📞 <b>Оставьте номер телефона</b>\n\n" +
    "Он понадобится в одном случае: если мастеру нужно срочно с вами связаться — " +
    "например, изменится время визита.\n\n" +
    "Номер видит только мастер, рассылок не будет. Можно пропустить — на запись это не влияет.";
  const kb = { keyboard: [[{ text: "📱 Поделиться номером", request_contact: true }],
                          [{ text: "Не сейчас" }]],
               resize_keyboard: true, one_time_keyboard: true };

  // Отметку ставим ТОЛЬКО после удачной отправки: раньше помечали заранее,
  // и когда сообщение не ушло, человек не получал просьбу уже никогда.
  const mark = async () => { try { await db.from("clients")
    .update({ phone_asked_at: new Date().toISOString() }).eq("telegram_user_id", tgId); } catch (e) {} };

  try {
    await bot.sendMessage(tgId, text, { parse_mode: "HTML", reply_markup: kb });
    await mark();
    console.log(`📞 Просьба о номере отправлена ${tgId}`);
    return;
  } catch (e) {
    // Telegram присылает причину в теле ответа — без неё диагностировать нечем
    console.error("askPhone (с кнопкой):", e.message, JSON.stringify(e.response?.body || null));
  }
  // Запасной путь: тем же способом, что и все остальные уведомления бота
  try {
    await bot.sendMessage(tgId, text + "\n\nЧтобы поделиться, отправьте контакт через скрепку → «Контакт».",
      { parse_mode: "HTML", disable_web_page_preview: true });
    await mark();
    console.log(`📞 Просьба о номере отправлена ${tgId} (без кнопки)`);
  } catch (e2) {
    console.error("askPhone (без кнопки):", e2.message, JSON.stringify(e2.response?.body || null));
    phoneAsked.delete(tgId);      // не пометили — попробуем при следующей записи
  }
};

// ── POST /notify_moderation ────────────────────────────────
app.post("/notify_moderation", async (req, res) => {
  const { type } = req.body || {};
  if (!type) return res.status(400).json({ error: "Missing type" });
  try {
    const result = await notifyModeration({ ...req.body, dashboardUrl: moderationLink() });
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ── POST /moderation/salon-apps ─────────────────────────────
   Заявки на салон для страницы модерации. Раньше страница читала
   salon_applications публичным ключом — вместе с телефонами заявителей
   её читал кто угодно. Теперь отдаём по тому же ключу модерации, по
   которому принимаются решения. */
app.post("/moderation/salon-apps", async (req, res) => {
  const { key } = req.body || {};
  if (!MODERATION_KEY) {
    return res.status(503).json({ error: "MODERATION_KEY не задан в переменных Railway" });
  }
  if (String(key || "") !== MODERATION_KEY) {
    return res.status(403).json({ error: "Неверный ключ модерации. Откройте страницу по ссылке из чата фаундеров." });
  }
  try {
    const { data, error } = await db.from("salon_applications")
      .select("*").eq("status", "pending").order("created_at", { ascending: true });
    if (error) return res.status(500).json({ error: error.message });
    const apps = data || [];
    // Есть ли у заявителя профили в Uspot — это меняет решение
    const tgs = [...new Set(apps.map((a) => a.telegram_user_id).filter(Boolean))];
    if (tgs.length) {
      const { data: owned } = await db.from("masters")
        .select("id, name, kind, telegram_user_id").in("telegram_user_id", tgs);
      const byTg = {};
      (owned || []).forEach((m) => { (byTg[m.telegram_user_id] = byTg[m.telegram_user_id] || []).push(m); });
      apps.forEach((a) => { a._owned = byTg[a.telegram_user_id] || []; });
    }
    res.json({ ok: true, rows: apps });
  } catch (e) {
    console.error("/moderation/salon-apps:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /moderation/decision ──────────────────────────────
// Одобрение и отказ по мастерам и заявкам на салон. Приходит со страницы
// модерации, ключ берётся из адреса этой страницы.
app.post("/moderation/decision", async (req, res) => {
  const { key, kind, id, action, reason } = req.body || {};
  if (!MODERATION_KEY) {
    return res.status(503).json({ error: "MODERATION_KEY не задан в переменных Railway — решения отключены" });
  }
  if (String(key || "") !== MODERATION_KEY) {
    return res.status(403).json({ error: "Неверный ключ модерации. Откройте страницу по ссылке из чата фаундеров." });
  }
  if (!id || (action !== "approve" && action !== "decline")) {
    return res.status(400).json({ error: "Нужны id и action" });
  }
  const why = String(reason || "").trim();
  if (action === "decline" && !why) {
    return res.status(400).json({ error: "Нужна причина отказа — её увидит человек" });
  }
  const now = new Date().toISOString();

  try {
    if (kind === "master") {
      /* Обновляем только строку в статусе pending: два одновременных нажатия
         не должны отправить человеку два сообщения. Кто первый — тот и решил. */
      const { data, error } = await db.from("masters")
        .update({
          moderation_status: action === "approve" ? "approved" : "declined",
          moderation_reason: action === "approve" ? null : why,
          moderated_at: now,
        })
        .eq("id", id).eq("moderation_status", "pending")
        .select("id, name, telegram_user_id");
      if (error) return res.status(500).json({ error: error.message });
      if (!data || data.length === 0) {
        return res.json({ ok: true, changed: false, note: "Решение уже принято" });
      }
      const m = data[0];
      if (m.telegram_user_id) {
        if (action === "approve") {
          await send(m.telegram_user_id,
            `✅ <b>Профиль одобрен</b>\n\n` +
            `${m.name}, вы в поиске Uspot — клиенты вас видят и могут записаться.\n` +
            `Персональная ссылка в кабинете заработала: отправьте её своим клиентам.\n\n` +
            `Дальнейшие правки профиля проверять не нужно — они применяются сразу.`,
            [[{ text: "Открыть кабинет", url: MINI_APP_URL }]]);
        } else {
          await send(m.telegram_user_id,
            `⚠️ <b>Профиль пока не прошёл проверку</b>\n\n` +
            `${m.name}, вот что нужно поправить:\n«${why}»\n\n` +
            `Откройте кабинет, внесите правки и нажмите «Отправить на проверку» — мы посмотрим ещё раз.`,
            [[{ text: "Открыть кабинет", url: MINI_APP_URL }]]);
        }
      }
      console.log(`🛡 Мастер ${m.name} → ${action}`);
      return res.json({ ok: true, changed: true });
    }

    if (kind === "salon_app") {
      const { data, error } = await db.from("salon_applications")
        .update({
          status: action === "approve" ? "approved" : "declined",
          reason: action === "approve" ? null : why,
          decided_at: now,
        })
        .eq("id", id).eq("status", "pending")
        .select("id, salon_name, telegram_user_id");
      if (error) return res.status(500).json({ error: error.message });
      if (!data || data.length === 0) {
        return res.json({ ok: true, changed: false, note: "Решение уже принято" });
      }
      const a = data[0];
      if (a.telegram_user_id) {
        if (action === "approve") {
          await send(a.telegram_user_id,
            `✅ <b>Заявка на салон одобрена</b>\n\n` +
            `«${a.salon_name}» можно создавать.\n` +
            `Откройте Uspot → «Вход для мастеров» → «Создать салон» — все шаги теперь доступны: ` +
            `адрес и логотип, прайс, часы работы и мастера.\n\n` +
            `После создания салона ничего согласовывать не нужно.`,
            [[{ text: "Создать салон", url: MINI_APP_URL }]]);
        } else {
          await send(a.telegram_user_id,
            `⚠️ <b>Заявка на салон отклонена</b>\n\n` +
            `«${a.salon_name}»\n\nПричина:\n«${why}»\n\n` +
            `Это не окончательно — поправьте и отправьте заявку заново в приложении.`,
            [[{ text: "Открыть Uspot", url: MINI_APP_URL }]]);
        }
      }
      console.log(`🛡 Заявка на салон «${a.salon_name}» → ${action}`);
      return res.json({ ok: true, changed: true });
    }

    return res.status(400).json({ error: "Неизвестный kind" });
  } catch (e) {
    console.error("moderation/decision:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /moderation/resubmit ──────────────────────────────
// Мастер поправил отклонённый профиль и просит посмотреть ещё раз.
// Ключ не нужен: единственное, что можно этим сделать, — вернуть
// собственную отклонённую строку в нашу очередь.
app.post("/moderation/resubmit", async (req, res) => {
  const { kind, id } = req.body || {};
  if (kind !== "master" || !id) return res.status(400).json({ error: "Нужны kind=master и id" });
  try {
    const { data, error } = await db.from("masters")
      .update({ moderation_status: "pending", moderation_reason: null, submitted_at: new Date().toISOString() })
      .eq("id", id).eq("moderation_status", "declined")
      .select("id, name, role, telegram_user_id");
    if (error) return res.status(500).json({ error: error.message });
    if (!data || data.length === 0) return res.json({ ok: true, changed: false });
    const m = data[0];
    await notifyModeration({
      type: "master_new", masterName: m.name, role: m.role,
      telegramId: m.telegram_user_id, repeat: true, dashboardUrl: moderationLink(),
    });
    console.log(`🛡 Мастер ${m.name} отправлен на повторную проверку`);
    res.json({ ok: true, changed: true });
  } catch (e) {
    console.error("moderation/resubmit:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /promo/slot ───────────────────────────────────────
// Скидка на конкретное окно прямо из «Продвижения». Нужна, чтобы
// горящее окно не просто показывали, а давали повод его забрать.
// Цену при записи всё равно считает сервер (см. /bookings) — здесь
// только условие, не цена.
app.post("/promo/slot", async (req, res) => {
  try {
    const c = await needCabinet(req, res); if (!c) return;
    const b = req.body || {};
    const masterId = typeof b.master_id === "string" && UUID_RE.test(b.master_id) ? b.master_id : null;
    if (!masterId || !c.visible.has(masterId)) return res.status(403).json({ error: "forbidden" });

    const date = String(b.date || "");
    const time = String(b.time || "").slice(0, 5);
    if (!DATE_RE.test(date) || !/^\d{2}:\d{2}$/.test(time)) return res.status(400).json({ error: "bad_request" });
    const todayIso = minskDateStr(0);
    if (date < todayIso || date > minskDateStr(14)) return res.status(400).json({ error: "bad_date" });

    const pct = Math.round(+b.pct || 0);
    /* Ноль — это «снять скидку». Потолок в 70% не из вредности:
       процент приходит из браузера, а цену по нему считает сервер. */
    if (pct !== 0 && (pct < 5 || pct > 70)) return res.status(400).json({ error: "bad_pct" });

    const { data: existing } = await db.from("promos").select("id")
      .eq("master_id", masterId).eq("slot_date", date).eq("slot_time", time + ":00").limit(1);
    const prev = (existing || [])[0];

    if (pct === 0) {
      if (prev) await db.from("promos").delete().eq("id", prev.id);
      return res.json({ ok: true, removed: true });
    }

    // Скидка на уже занятое окно — деньги на ветер: отдавать нечего
    const { data: busy } = await db.from("bookings")
      .select("booked_time, duration_min").eq("master_id", masterId).eq("booked_date", date)
      .not("status", "in", "(cancelled,declined)");
    const start = toMinutes(time);
    if ((busy || []).some((x) => {
      const s2 = toMinutes(String(x.booked_time || "").slice(0, 5)), d2 = +x.duration_min || 60;
      return s2 < start + 30 && s2 + d2 > start;
    })) return res.status(409).json({ error: "slot_taken" });

    const row = {
      master_id: masterId, service_name: null, discount_pct: pct,
      orig_price: null, promo_price: null,
      title: `Горящее окно ${time}`,
      description: `Скидка ${pct}% на запись в ${time}`,
      valid_from: date, valid_until: date,          // сгорает вместе с окном
      total_slots: 1, slots_left: 1,                // одно окно — одна запись
      slot_date: date, slot_time: time + ":00",
      is_active: true,
    };
    const q = prev
      ? db.from("promos").update(row).eq("id", prev.id).select("id")
      : db.from("promos").insert([row]).select("id");
    const { data: saved, error } = await q;
    if (error) { console.error("Скидка на окно:", error.message); return res.status(500).json({ error: "save_failed" }); }
    res.json({ ok: true, id: (saved || [])[0]?.id || prev?.id || null, pct });
  } catch (e) {
    console.error("Скидка на окно:", e.message);
    res.status(500).json({ error: "save_failed" });
  }
});

// ── POST /promo/slot/list ──────────────────────────────────
// Какие окна этого дня уже со скидкой. Нужен кабинету, чтобы
// показать поставленные скидки и дать их снять.
app.post("/promo/slot/list", async (req, res) => {
  try {
    const c = await needCabinet(req, res); if (!c) return;
    const b = req.body || {};
    const masterId = typeof b.master_id === "string" && UUID_RE.test(b.master_id) ? b.master_id : null;
    if (!masterId || !c.visible.has(masterId)) return res.status(403).json({ error: "forbidden" });
    const date = String(b.date || "");
    if (!DATE_RE.test(date)) return res.status(400).json({ error: "bad_request" });
    const { data } = await db.from("promos")
      .select("slot_time, discount_pct").eq("master_id", masterId)
      .eq("slot_date", date).eq("is_active", true).not("slot_date", "is", null);
    const out = {};
    (data || []).forEach((p) => { out[String(p.slot_time).slice(0, 5)] = +p.discount_pct || 0; });
    res.json({ ok: true, discounts: out });
  } catch (e) {
    console.error("Скидки на окна:", e.message);
    res.status(500).json({ error: "read_failed" });
  }
});

/* ═══ ПРОДВИЖЕНИЕ: сторис для мастера ═══════════════════════════
   Опубликовать за мастера в инстаграм нельзя, и дело не в том, что
   нам лень. Публикация через Graph API требует бизнес-аккаунта с
   привязанной страницей Facebook и ревью Meta, а главное — стикеры,
   включая стикер «Ссылка», через API не ставятся. Сторис без
   кликабельной ссылки хуже той, что мастер выложил руками. Поэтому
   бот не публикует, а отдаёт готовую картинку: в Telegram — одним
   тапом через shareToStory, в инстаграм — сохранением в галерею.

   Картинки нигде не храним. И shareToStory, и downloadFile требуют
   HTTPS-адрес, поэтому свежие PNG лежат в памяти процесса и
   отдаются по одноразовому адресу полчаса — ровно пока мастер
   смотрит превью и жмёт «Поделиться». Заводить под это хранилище
   незачем: не нужно ни чистить его, ни раздавать на него права.
   Адрес открыт без сессии, иначе Telegram не смог бы забрать файл;
   защита — в неугадываемом токене и в том, что персональных данных
   на картинке нет по построению.                                 */

const storyData = require("./story/data")({ db, BOOK_LEAD_MIN });
const { render: renderStory } = require("./story");
const { renderCard } = require("./story/card");

const STORY_TTL_MS = 30 * 60 * 1000;
const STORY_MAX    = 24;                    /* верхняя граница памяти под кэш: тема
                                               «с фото» весит около мегабайта, значит
                                               худший случай — порядка 24 МБ. */
/* Насколько громко звучит площадка на картинке: "sign" — только подпись
   в подвале, "mark" — плюс знак в фоне, "bold" — плюс фирменный градиент
   на подвале. Выбор мастеру не отдаём: это наш фирменный стиль, а не
   настройка. Меняется здесь одной строкой.                          */
const STORY_BRAND = "mark";
/* Строка под названием в углу картинки. Пусто — только «Uspot». */
const STORY_TAGLINE = "ЛУЧШИЙ МАСТЕР РЯДОМ";
/* Призыв в подвале зависит от того, куда уедет картинка. В инстаграме
   сторис не нажимается ни в каком виде — там нужна инструкция, где
   лежит живая ссылка. В канале Telegram под постом стоит настоящая
   кнопка, и звать надо прямо. */
const STORY_CTA_IG = "Запись в шапке профиля";
const STORY_CTA_TG = "Записаться  →";
const STORY_FORMATS = ["slots", "week", "hot", "review"];
/* Какой день просит кабинет: слово или прямая дата. Дату не доверяем
   как есть — отдаём дальше только то, что похоже на дату; какой день
   за ней стоит и влезает ли он в горизонт, решает story/data. */
const askedScope = (v, fallback) => {
  const s = String(v || "");
  if (s === "today" || s === "tomorrow") return s;
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : fallback;
};
const STORY_THEMES  = ["dark", "light", "photo"];
const storyCache = new Map();               // токен → { png, at, tgId }

const storySweep = () => {
  const now = Date.now();
  for (const [k, v] of storyCache) if (now - v.at > STORY_TTL_MS) storyCache.delete(k);
  // Map хранит порядок вставки, поэтому первым уходит самый старый
  while (storyCache.size > STORY_MAX) storyCache.delete(storyCache.keys().next().value);
};
setInterval(storySweep, 5 * 60 * 1000);

/* Рендер стоит процессорного времени, а процесс у нас один на всё.
   Двадцать картинок в минуту — это сильно больше, чем нужно живому
   мастеру, и сильно меньше, чем нужно, чтобы положить бота.      */
const storyRate = new Map();
const storyTooOften = (tgId) => {
  const now = Date.now();
  const r = storyRate.get(tgId) || { n: 0, at: now };
  if (now - r.at > 60000) { r.n = 0; r.at = now; }
  r.n += 1; storyRate.set(tgId, r);
  return r.n > 20;
};

// ── GET /story/:file ───────────────────────────────────────
// Картинка по одноразовому адресу. Отдаём и Telegram, и браузеру.
app.get("/story/:file", (req, res) => {
  const tok = String(req.params.file || "").replace(/\.png$/i, "");
  const hit = storyCache.get(tok);
  if (!hit || Date.now() - hit.at > STORY_TTL_MS) return res.status(404).send("not found");
  res.set("Content-Type", "image/png");
  res.set("Cache-Control", "private, max-age=600");
  res.send(hit.png);
});

// ════════════════════════════════════════════════════════════
// ПУБЛИЧНАЯ КАРТОЧКА МАСТЕРА — uspot.by/m/<слаг>
// ════════════════════════════════════════════════════════════
/* Адрес uspot.by/m/anna_kovalski напечатан на каждой сторис и живёт в
   шапке профиля. Вставленный в переписку, он до сих пор разворачивался
   в превью бота: наше имя, наше описание, ничего про мастера. А нажать
   на саму сторис нельзя — Instagram не даёт API для кликабельных
   стикеров. Значит кликабельным носителем становится ссылка, и ей
   нужна своя карточка: имя мастера, свободные окошки, призыв.

   Отсюда две ручки: разметку страницы собирает Netlify, данные и
   картинку отдаёт бот. Обе публичные — это и есть реклама. */

const CARD_TTL_MS = 10 * 60 * 1000;         // окна меняются, карточка не должна врать
const cardCache = new Map();                // слаг → { png, at }
const slugCache = { at: 0, map: new Map() };

/* Слаг считается из имени, отдельной колонки в базе нет. Список
   маленький, поэтому раз в пять минут перечитываем всех видимых и
   строим соответствие целиком — так не нужно ни ILIKE, ни индекс.
   Два одинаковых имени дадут один слаг: берём того, кто зарегистрирован
   раньше, чтобы ссылка не переезжала между людьми от перезапуска. */
const resolveSlug = async (slug) => {
  const key = String(slug || "").toLowerCase();
  if (!key) return null;
  if (Date.now() - slugCache.at > 5 * 60 * 1000) {
    const { data } = await db.from("masters")
      .select("id, name, created_at, kind, salon_id")
      .eq("is_active", true).eq("moderation_status", "approved");
    const map = new Map();
    for (const m of (data || []).slice().sort((a, b) =>
      String(a.created_at || "").localeCompare(String(b.created_at || "")))) {
      /* Мастер салона своей публичной страницы не получает: клиент
         записывается в салон, и ссылка должна вести туда. */
      if (m.salon_id && m.kind !== "salon") continue;
      const sl = storyData.toSlug(m.name || "");
      if (sl && !map.has(sl)) map.set(sl, m.id);
    }
    slugCache.map = map;
    slugCache.at = Date.now();
  }
  return slugCache.map.get(key) || null;
};

/* Когда именно, словами для предложения: «свободные окошки <когда>». */
const WHEN_WEEKDAY = ["в воскресенье", "в понедельник", "во вторник", "в среду",
                      "в четверг", "в пятницу", "в субботу"];
const whenWord = (iso, dayOffset) => {
  if (dayOffset === 0) return "сегодня";
  if (dayOffset === 1) return "завтра";
  return WHEN_WEEKDAY[new Date(iso + "T12:00:00Z").getUTCDay()] || "на днях";
};

/* Что показать на карточке: ближайший день, где есть окна. Сначала
   завтра, потом сегодня, потом вся неделя вперёд.

   Неделя здесь не роскошь. Ссылка висит в шапке профиля неделями, а
   «сегодня и завтра» в пятницу вечером пусты у каждого, у кого суббота
   выходная, — и карточка обезличивалась ровно на выходные, когда люди
   и листают. Окон нет нигде — отдаём имя, услуги и призыв: пустую
   карточку не показываем никогда. */
const cardContent = async (masterId) => {
  for (const scope of [1, 0, 2, 3, 4, 5, 6, 7]) {
    const built = await storyData.slotsStory(masterId, scope,
      { findSlotDiscounts: slotDiscountsFor });
    if (built.error) continue;
    const d = built.data;
    const times = (d.groups || []).flatMap((g) => g.times || []);
    if (!times.length) continue;
    return { master: d.master, title: d.title, dateLabel: d.dateLabel,
             priceLine: d.priceLine, times, free: built.meta.free,
             when: whenWord(built.meta.date, built.meta.dayOffset) };
  }
  const e = await storyData.loadPublicCard(masterId);
  return e && { master: e, title: "Запись онлайн", dateLabel: "", priceLine: e.meta || "",
                times: [], free: 0 };
};

// ── GET /m/:slug/meta ──────────────────────────────────────
// Данные для разметки страницы. Netlify забирает их и вклеивает в теги.
app.get("/m/:slug/meta", async (req, res) => {
  try {
    const id = await resolveSlug(req.params.slug);
    if (!id) return res.status(404).json({ ok: false, error: "not_found" });
    const c = await cardContent(id);
    if (!c) return res.status(404).json({ ok: false, error: "not_found" });
    const slug = String(req.params.slug).toLowerCase();
    res.set("Cache-Control", "public, max-age=300");
    res.json({
      ok: true,
      name: c.master.name,
      role: c.master.role || "",
      title: `${c.master.name}${c.master.role ? " · " + c.master.role : ""}`,
      description: c.times.length
        ? `Свободные окошки ${c.when}: ${c.times.map((t) => t.t).join(", ")}. Запись за минуту, без звонков.`
        : "Запись за минуту, без звонков. Посмотрите свободное время и выберите удобное.",
      /* Метка дня в адресе. Telegram кэширует превью по ссылке и держит
         его долго: без метки однажды показанная карточка застыла бы на
         этом дне навсегда, а окошки на ней меняются. С меткой адрес
         меняется раз в сутки, и превью обновляется само. */
      image: `${BOT_WEBHOOK_BASE}/m/${encodeURIComponent(slug)}/card.png?d=${storyData.minskDateStr(0)}`,
      deeplink: `https://t.me/UspotTG_bot/Uspot_BY?startapp=Uspot-${encodeURIComponent(slug)}`,
      free: c.free,
    });
  } catch (e) {
    console.error("/m/:slug/meta:", e.message);
    res.status(500).json({ ok: false, error: "meta_failed" });
  }
});

// ── GET /m/:slug/card.png ──────────────────────────────────
// Картинка превью. Её запрашивает не человек, а Telegram и прочие
// обходчики ссылок, поэтому отдаём публично и с общим кэшем.
app.get("/m/:slug/card.png", async (req, res) => {
  try {
    const slug = String(req.params.slug || "").toLowerCase();
    const hit = cardCache.get(slug);
    if (hit && Date.now() - hit.at < CARD_TTL_MS) {
      res.set("Content-Type", "image/png");
      res.set("Cache-Control", "public, max-age=600");
      return res.send(hit.png);
    }
    const id = await resolveSlug(slug);
    if (!id) return res.status(404).send("not found");
    const c = await cardContent(id);
    if (!c) return res.status(404).send("not found");
    const { png } = renderCard({ ...c, tagline: STORY_TAGLINE });
    cardCache.set(slug, { png, at: Date.now() });
    while (cardCache.size > 40) cardCache.delete(cardCache.keys().next().value);
    res.set("Content-Type", "image/png");
    res.set("Cache-Control", "public, max-age=600");
    res.send(png);
  } catch (e) {
    console.error("/m/:slug/card.png:", e.message);
    res.status(500).send("render failed");
  }
});

// ── POST /story/make ───────────────────────────────────────
// Собрать сторис. master_id из запроса — просьба, а не право:
// пересекаем с теми, кого видит эта сессия.
app.post("/story/make", async (req, res) => {
  try {
    const c = await needCabinet(req, res); if (!c) return;
    const b = req.body || {};
    const masterId = typeof b.master_id === "string" && UUID_RE.test(b.master_id) ? b.master_id : null;
    if (!masterId || !c.visible.has(masterId)) return res.status(403).json({ error: "forbidden" });
    if (storyTooOften(c.tgId)) return res.status(429).json({ error: "too_often" });

    const format = STORY_FORMATS.includes(b.format) ? b.format : "slots";
    const theme  = STORY_THEMES.includes(b.theme)   ? b.theme  : "dark";
    /* 24 знака хватало на «Свободные окошки», но не на «На понедельник
       много свободного времени». Заголовок на картинке переносится в
       две строки и подбирает кегль, так что предел можно поднять. */
    const title  = typeof b.title === "string" ? b.title.trim().slice(0, 48) : "";
    /* Услуга, под которую считаются окна. Имя из запроса не доверяем
       как есть — просто ищем его в прайсе; чужого там не найдётся. */
    const service = typeof b.service === "string" ? b.service.trim().slice(0, 120) : "";
    const opts   = { title: title || undefined, showPrice: b.show_price !== false,
                     service: service || undefined };

    const built =
      format === "week"   ? await storyData.weekStory(masterId, opts) :
      format === "hot"    ? await storyData.hotStory(masterId, askedScope(b.scope, "today"),
                              { ...opts, findPromo: activePromoFor, promoPrice: promoPriceFor,
                                findSlotPromo: slotPromoFor }) :
      format === "review" ? await storyData.reviewStory(masterId,
                              { ...opts, reviewId: typeof b.review_id === "string" ? b.review_id : undefined }) :
                            await storyData.slotsStory(masterId, askedScope(b.scope, "tomorrow"),
                              { ...opts, findSlotDiscounts: slotDiscountsFor });
    if (built.error) return res.status(409).json({ error: built.error });

    const t0 = Date.now();
    const shot = { format: built.format, theme, data: built.data,
                   brand: STORY_BRAND, tagline: STORY_TAGLINE };
    const { png } = renderStory({ ...shot, cta: STORY_CTA_IG });
    const tok = crypto.randomBytes(16).toString("hex");
    /* Держим и исходные доводы: для поста в канал ту же картинку
       пересобираем с другим призывом, чтобы мастер не выбирал заранее,
       куда именно он её денет. */
    storyCache.set(tok, { png, at: Date.now(), tgId: c.tgId, shot });
    storySweep();

    res.json({
      ok: true, token: tok,
      url: `${BOT_WEBHOOK_BASE}/story/${tok}.png`,
      link: `https://${built.data.master.link}`,
      /* Какая фраза уехала на картинку: кабинет её показывает, чтобы
         мастер видел, что именно опубликует, и мог взять другую. */
      title: built.data.title || "",
      meta: built.meta, bytes: png.length, ms: Date.now() - t0,
    });
  } catch (e) {
    console.error("Сторис: сборка не удалась —", e.message);
    res.status(500).json({ error: "render_failed" });
  }
});

// ── POST /story/titles ─────────────────────────────────────
// Варианты заголовка под выбранный формат и день.
app.post("/story/titles", async (req, res) => {
  try {
    const c = await needCabinet(req, res); if (!c) return;
    const masterId = String(req.body?.master_id || "");
    if (!UUID_RE.test(masterId) || !c.visible.has(masterId)) return res.status(403).json({ error: "forbidden" });
    const format = STORY_FORMATS.includes(req.body?.format) ? req.body.format : "slots";
    const service = typeof req.body?.service === "string" ? req.body.service.trim().slice(0, 120) : "";
    const r = await storyData.titleOptions(masterId, {
      format, scope: askedScope(req.body?.scope, "tomorrow"), service: service || undefined });
    if (r.error) return res.status(409).json({ error: r.error });
    res.json({ ok: true, titles: r.titles });
  } catch (e) {
    console.error("/story/titles:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /story/reviews ────────────────────────────────────
// Отзывы, из которых мастер выбирает, какой положить на картинку.
app.post("/story/reviews", async (req, res) => {
  try {
    const c = await needCabinet(req, res); if (!c) return;
    const masterId = String(req.body?.master_id || "");
    if (!UUID_RE.test(masterId) || !c.visible.has(masterId)) return res.status(403).json({ error: "forbidden" });
    const r = await storyData.pickableReviews(masterId);
    if (r.error) return res.status(409).json({ error: r.error });
    res.json({ ok: true, reviews: r.reviews });
  } catch (e) {
    console.error("/story/reviews:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /story/days ───────────────────────────────────────
// Дни со свободным временем — по ним кабинет рисует выбор дня.
app.post("/story/days", async (req, res) => {
  try {
    const c = await needCabinet(req, res); if (!c) return;
    const masterId = String(req.body?.master_id || "");
    if (!UUID_RE.test(masterId) || !c.visible.has(masterId)) return res.status(403).json({ error: "forbidden" });
    const service = typeof req.body?.service === "string" ? req.body.service.trim().slice(0, 120) : "";
    const r = await storyData.freeDays(masterId, { service: service || undefined });
    if (r.error) return res.status(409).json({ error: r.error });
    res.json({ ok: true, days: r.days });
  } catch (e) {
    console.error("/story/days:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /story/send ───────────────────────────────────────
// Прислать картинку в чат. Это запасной путь к инстаграму для тех,
// у кого клиент Telegram старее downloadFile, и одновременно самый
// надёжный: из чата картинку сохраняют удержанием пальца.
app.post("/story/send", async (req, res) => {
  const tgId = needSession(req, res); if (!tgId) return;
  const hit = storyCache.get(String(req.body?.story_token || ""));
  if (!hit || hit.tgId !== tgId || Date.now() - hit.at > STORY_TTL_MS) {
    return res.status(404).json({ error: "expired" });
  }
  const link = String(req.body?.link || "").slice(0, 120);
  try {
    await bot.sendPhoto(tgId, hit.png, {
      caption: `Готово. Сохраните картинку и выложите в сторис.\n\n` +
        `В инстаграме добавьте стикер <b>«Ссылка»</b> и вставьте адрес — он уже скопирован:\n` +
        `<code>${link || "uspot.by"}</code>`,
      parse_mode: "HTML",
    }, { filename: "uspot-story.png", contentType: "image/png" });
    res.json({ ok: true });
  } catch (e) {
    console.error("Сторис: отправка в чат не удалась —", e.message);
    res.status(502).json({ error: "send_failed" });
  }
});

// ════════════════════════════════════════════════════════════
// КАНАЛ МАСТЕРА — пост с настоящей кнопкой «Записаться»
// ════════════════════════════════════════════════════════════
/* По сторис в инстаграме нажать нельзя, по превью ссылки — можно, но
   это всё ещё ссылка. Пост в Telegram-канале — единственное место, где
   под картинкой стоит настоящая кнопка.

   Важная частность: в канале работает только кнопка-ссылка. Кнопки
   web_app Telegram разрешает лишь в личной переписке, и пост с такой
   кнопкой канал просто не примет. Поэтому ведём на тот же адрес
   t.me/…?startapp=, что и везде, — он открывает мини-апп сам. */

const channelLinkOf = async (masterId) => {
  const { data } = await db.from("master_channels").select("*").eq("master_id", masterId).maybeSingle();
  return data || null;
};

/* Можно ли этому человеку привязать этот канал. Две проверки, и обе
   обязательны: бот должен уметь там публиковать, а человек — владеть
   каналом. Без второй любой мастер привязал бы себе чужой канал, в
   который нас когда-то добавили администратором. */
const checkChannel = async (raw, userTgId) => {
  const asked = String(raw || "").trim().replace(/^https?:\/\/t\.me\//i, "").replace(/^@/, "");
  if (!asked) return { error: "empty" };
  const chatRef = /^-?\d+$/.test(asked) ? asked : `@${asked}`;

  let chat;
  try {
    chat = await bot.getChat(chatRef);
  } catch (e) {
    return { error: "chat_not_found" };
  }
  if (chat.type !== "channel") return { error: "not_a_channel" };

  let me, him;
  try {
    const self = await bot.getMe();
    me  = await bot.getChatMember(chat.id, self.id);
    him = await bot.getChatMember(chat.id, Number(userTgId));
  } catch (e) {
    return { error: "cannot_read_members" };
  }
  if (me.status !== "administrator" || me.can_post_messages === false) return { error: "bot_not_admin" };
  if (!["creator", "administrator"].includes(him.status)) return { error: "not_your_channel" };

  return { chat_id: String(chat.id), title: chat.title || "", username: chat.username || "" };
};

const CHANNEL_PROBLEM = {
  empty:              "Не вижу адреса канала.",
  chat_not_found:     "Такого канала нет или бот его не видит. Проверьте адрес и добавьте @UspotTG_bot в администраторы.",
  not_a_channel:      "Это не канал, а чат или группа. Пост с кнопкой можно опубликовать только в канале.",
  cannot_read_members: "Не удалось проверить права. Добавьте @UspotTG_bot в администраторы канала.",
  bot_not_admin:      "Бот не администратор канала или ему не разрешено публиковать. Дайте право «Публикация сообщений».",
  not_your_channel:   "Вы не администратор этого канала — привязать его может только владелец.",
};

// ── POST /channel/status ───────────────────────────────────
app.post("/channel/status", async (req, res) => {
  try {
    const c = await needCabinet(req, res); if (!c) return;
    const masterId = String(req.body?.master_id || "");
    if (!UUID_RE.test(masterId) || !c.visible.has(masterId)) return res.status(403).json({ error: "forbidden" });
    const row = await channelLinkOf(masterId);
    res.json({ ok: true, channel: row && { title: row.title, username: row.username,
                                            posts: row.posts, last_post_at: row.last_post_at } });
  } catch (e) {
    console.error("/channel/status:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /channel/link ─────────────────────────────────────
app.post("/channel/link", async (req, res) => {
  try {
    const c = await needCabinet(req, res); if (!c) return;
    const masterId = String(req.body?.master_id || "");
    if (!UUID_RE.test(masterId) || !c.visible.has(masterId)) return res.status(403).json({ error: "forbidden" });

    const r = await checkChannel(req.body?.channel, c.tgId);
    if (r.error) return res.status(400).json({ error: r.error, message: CHANNEL_PROBLEM[r.error] || "Не вышло." });

    /* Один канал — одному кабинету. Иначе двое мастеров постили бы в
       общий канал, и каждый думал бы, что он там один. */
    const { data: taken } = await db.from("master_channels")
      .select("master_id").eq("chat_id", r.chat_id).neq("master_id", masterId).limit(1);
    if (taken && taken.length) {
      return res.status(409).json({ error: "channel_taken",
        message: "Этот канал уже привязан к другому кабинету." });
    }

    const { error } = await db.from("master_channels").upsert({
      master_id: masterId, chat_id: r.chat_id, title: r.title, username: r.username,
      linked_by: String(c.tgId), linked_at: new Date().toISOString(),
    }, { onConflict: "master_id" });
    if (error) { console.error("/channel/link:", error.message); return res.status(500).json({ error: "save_failed" }); }

    console.log(`📣 Канал привязан: кабинет ${masterId} → ${r.title} (${r.chat_id})`);
    res.json({ ok: true, channel: { title: r.title, username: r.username } });
  } catch (e) {
    console.error("/channel/link:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /channel/unlink ───────────────────────────────────
app.post("/channel/unlink", async (req, res) => {
  try {
    const c = await needCabinet(req, res); if (!c) return;
    const masterId = String(req.body?.master_id || "");
    if (!UUID_RE.test(masterId) || !c.visible.has(masterId)) return res.status(403).json({ error: "forbidden" });
    await db.from("master_channels").delete().eq("master_id", masterId);
    res.json({ ok: true });
  } catch (e) {
    console.error("/channel/unlink:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /channel/post ─────────────────────────────────────
// Публикация собранной картинки в канал мастера, с кнопкой под ней.
app.post("/channel/post", async (req, res) => {
  try {
    const c = await needCabinet(req, res); if (!c) return;
    const masterId = String(req.body?.master_id || "");
    if (!UUID_RE.test(masterId) || !c.visible.has(masterId)) return res.status(403).json({ error: "forbidden" });

    const hit = storyCache.get(String(req.body?.story_token || ""));
    if (!hit || hit.tgId !== c.tgId || Date.now() - hit.at > STORY_TTL_MS) {
      return res.status(404).json({ error: "expired", message: "Картинка устарела — соберите заново." });
    }
    const row = await channelLinkOf(masterId);
    if (!row) return res.status(400).json({ error: "no_channel", message: "Канал не привязан." });

    /* Права могли отобрать после привязки — проверяем перед каждой
       публикацией, иначе мастер увидит «опубликовано», а поста нет. */
    let self;
    try {
      self = await bot.getMe();
      const me = await bot.getChatMember(row.chat_id, self.id);
      if (me.status !== "administrator" || me.can_post_messages === false) {
        return res.status(400).json({ error: "bot_not_admin", message: CHANNEL_PROBLEM.bot_not_admin });
      }
    } catch (e) {
      return res.status(400).json({ error: "cannot_read_members", message: CHANNEL_PROBLEM.cannot_read_members });
    }

    /* В канале под постом живая кнопка — пересобираем картинку с прямым
       призывом вместо инструкции про шапку профиля. Не вышло (картинка
       старая, доводов не осталось) — отправляем ту, что есть. */
    let png = hit.png;
    if (hit.shot) {
      try { png = renderStory({ ...hit.shot, cta: STORY_CTA_TG }).png; }
      catch (e) { console.error("📣 Пересборка под канал не удалась:", e.message); }
    }

    const caption = String(req.body?.caption || "").trim().slice(0, 900);
    const slug = storyData.toSlug(String(req.body?.name || ""));
    const url = `https://t.me/UspotTG_bot/Uspot_BY?startapp=Uspot-${encodeURIComponent(slug || "")}`;

    let msg;
    try {
      msg = await bot.sendPhoto(row.chat_id, png, {
        caption: caption || undefined,
        parse_mode: caption ? "HTML" : undefined,
        reply_markup: { inline_keyboard: [[{ text: "Записаться", url }]] },
      }, { filename: "uspot.png", contentType: "image/png" });
    } catch (e) {
      console.error("📣 Пост в канал не ушёл:", e.message);
      return res.status(502).json({ error: "post_failed",
        message: "Telegram не принял пост. Проверьте, что бот всё ещё администратор." });
    }

    await db.from("master_channels").update({
      last_post_at: new Date().toISOString(), posts: (+row.posts || 0) + 1,
    }).eq("master_id", masterId);

    const link = row.username && msg?.message_id
      ? `https://t.me/${row.username}/${msg.message_id}` : null;
    console.log(`📣 Пост в канал ${row.title} (${row.chat_id}) от кабинета ${masterId}`);
    res.json({ ok: true, link });
  } catch (e) {
    console.error("/channel/post:", e.message);
    res.status(500).json({ error: e.message });
  }
});

/* ─── Вечерний сигнал: завтра почти пусто ──────────────────────
   Экран «Продвижение» работает только если в него зашли, а заходят
   в него редко. Поэтому вечером бот сам смотрит завтрашний день
   каждого кабинета и, если он почти свободен, предлагает собрать
   сторис — пока окна ещё можно продать.

   Отметку в базе ставим ДО отправки и по первичному ключу: кто
   первым вставил строку (кабинет + дата), тот и шлёт. Проверять
   «а не слали ли уже» и потом слать нельзя — между проверкой и
   отправкой успевает влезть второй проход.

   Разбираем кабинет один раз за вечер, даже если решили не слать:
   так проход не перечитывает расписание каждые четверть часа. День,
   который опустеет позже, закроет сигнал об отмене — он приходит
   сразу и с той же кнопкой.                                      */
const NUDGE_FROM_MIN = 19 * 60;        // окно отправки по Минску
const NUDGE_TO_MIN   = 21 * 60;
const NUDGE_MIN_FREE = 3;              // ради двух окон будить не стоит
const NUDGE_COOLDOWN_DAYS = 3;         // не чаще раза в три дня на кабинет
const NUDGE_KEEP_DAYS = 30;            // сколько держим отметки

const minskMinutesNow = () => {
  const d = new Date(Date.now() + MINSK_OFFSET_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};

let nudgeRunning = false;

const runStoryNudges = async () => {
  if (nudgeRunning) return;
  const mins = minskMinutesNow();
  if (mins < NUDGE_FROM_MIN || mins >= NUDGE_TO_MIN) return;
  nudgeRunning = true;
  const target = minskDateStr(1);
  try {
    /* Кабинеты, у которых есть куда писать и кого показывать:
       непрошедший модерацию профиль в поиске не виден, звать его
       рекламировать свободные окна незачем. */
    const { data: cabs, error } = await db.from("masters")
      .select("id, name, kind, telegram_user_id")
      .not("telegram_user_id", "is", null)
      .eq("is_active", true)
      .eq("moderation_status", "approved");
    if (error) { console.error("🪟 Вечерний сигнал: не прочитать кабинеты —", error.message); return; }

    /* Пауза между сигналами. У мастера, к которому пока не ходят,
       свободен каждый вечер — без паузы он получал бы это письмо
       ежедневно и очень быстро перестал бы его открывать. */
    const { data: recent } = await db.from("story_nudges")
      .select("master_id").eq("sent", true).gte("target_date", minskDateStr(1 - NUDGE_COOLDOWN_DAYS));
    const cooling = new Set((recent || []).map((r) => r.master_id));

    let claimed = 0, sent = 0;
    for (const m of cabs || []) {
      // Захват: дубликат первичного ключа означает «этот вечер уже разобран»
      const { error: clash } = await db.from("story_nudges")
        .insert([{ master_id: m.id, target_date: target }]);
      if (clash) continue;
      claimed += 1;

      let why = "";
      try {
        if (cooling.has(m.id)) {
          why = "недавно уже писали";
        } else {
          const built = await storyData.slotsStory(m.id, "tomorrow");
          if (built.error) why = built.error;
          else if (!built.meta.open) why = "день занят";
          else if (built.meta.free < NUDGE_MIN_FREE) why = "мало окон";
          else {
            const n = built.meta.free;
            const word = n % 10 === 1 && n % 100 !== 11 ? "окно"
              : (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20)) ? "окна" : "окон";
            const res = await sendEx(m.telegram_user_id,
              `🪟 <b>Завтра почти пусто</b>\n\n` +
              `${built.data.dateLabel.replace(/^Завтра, /, "")} — свободно ${n} ${word}.\n` +
              `Расскажите о них в сторис: картинка соберётся за минуту.`,
              [[{ text: "📣 Рассказать про окна",
                  web_app: { url: `${MINI_APP_URL}?startapp=story` } }]],
              { kind: "story_nudge", audience: "master" });
            if (res.msg) { sent += 1; why = "отправлено"; }
            else why = `не доставлено: ${res.error}`;
          }
        }
      } catch (e) {
        why = `сбой: ${e.message}`;
        console.error(`🪟 Вечерний сигнал: кабинет ${m.id} —`, e.message);
      }
      await db.from("story_nudges")
        .update({ sent: why === "отправлено", reason: why.slice(0, 200) })
        .eq("master_id", m.id).eq("target_date", target);
    }
    if (claimed) console.log(`🪟 Вечерний сигнал на ${target}: разобрано ${claimed}, отправлено ${sent}`);

    // Старые отметки не нужны: они только про «уже разбирали этот вечер»
    const edge = minskDateStr(-NUDGE_KEEP_DAYS);
    await db.from("story_nudges").delete().lt("target_date", edge);
    lastPass.storyNudge = new Date().toISOString();
  } catch (e) {
    console.error("🪟 Вечерний сигнал:", e.message);
  } finally {
    nudgeRunning = false;
  }
};
setInterval(runStoryNudges, 15 * 60 * 1000);

// ── POST /feedback ─────────────────────────────────────────
app.post("/feedback", async (req, res) => {
  const { message, user_name, user_telegram_id, user_role } = req.body;
  if (!message) return res.status(400).json({ error: "Missing message" });
  try {
    const result = await notifyFeedback({ message, user_name, user_telegram_id, user_role });
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /health ────────────────────────────────────────────
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    uptime: Math.round(process.uptime()) + "s",
    gcal: !!google && !!GCAL_CLIENT_ID,
    // Когда последний раз прошли фоновые проверки: «жив» процесс ещё не значит, что работают циклы
    last: lastPass,
    ledger: !ledgerBroken,
  });
});

// ── GET /notify_test — quick diagnostic ping ───────────────
// Пинг остался — им проверяют, жив ли Realtime, — но теперь за ключом.
// Без ключа это была кнопка «написать от имени Uspot кому угодно».
app.get("/notify_test", async (req, res) => {
  const { tg_id, k } = req.query;
  if (!MODERATION_KEY) return res.status(503).json({ error: "MODERATION_KEY не задан в Railway — пинг отключён" });
  if (String(k || "") !== MODERATION_KEY) {
    console.warn("🚫 /notify_test: неверный ключ. Источник:", req.ip || "?");
    return res.status(403).json({ error: "forbidden" });
  }
  if (!tg_id) return res.status(400).json({ error: "Pass ?k=<MODERATION_KEY>&tg_id=YOUR_TELEGRAM_ID" });
  await send(tg_id,
    `🧪 <b>Тест уведомлений Uspot</b>\n\n` +
    `✅ Бот работает\n` +
    `✅ Realtime активен\n` +
    `🕐 Время сервера: ${new Date().toISOString()}\n\n` +
    `Если вы получили это сообщение — уведомления работают! 💜`
  );
  res.json({ ok: true, sent_to: tg_id });
});

// ════════════════════════════════════════════════════════════
// GOOGLE CALENDAR OAUTH ENDPOINTS  — Bug #5
// ════════════════════════════════════════════════════════════

// GET /gcal/auth?master_tg_id=XXX — generates OAuth URL for master
app.get("/gcal/auth", async (req, res) => {
  if (!google || !GCAL_CLIENT_ID) {
    return res.status(503).json({
      error: "Google Calendar not configured. Add GCAL_CLIENT_ID, GCAL_CLIENT_SECRET, GCAL_REDIRECT_URI to Railway env vars.",
      setup_url: "https://console.cloud.google.com/apis/credentials"
    });
  }
  const { master_tg_id } = req.query;
  if (!master_tg_id) return res.status(400).json({ error: "Missing master_tg_id" });
  const url = getGcalAuthUrl(master_tg_id);
  res.json({ ok: true, auth_url: url });
});

// GET /gcal/callback — Google redirects here with the auth code
app.get("/gcal/callback", async (req, res) => {
  const { code, state: masterTgId } = req.query;
  if (!code || !masterTgId) return res.status(400).send("Missing code or state");

  const oauth2 = getOAuth2Client();
  if (!oauth2) return res.status(503).send("GCal not configured");

  try {
    const { tokens } = await oauth2.getToken(code);
    // Store tokens in Supabase
    await db.from("master_gcal_tokens").upsert({
      master_telegram_id: String(masterTgId),
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expiry_date: tokens.expiry_date,
      updated_at: new Date().toISOString(),
    }, { onConflict: "master_telegram_id" });

    // Notify master in Telegram that connection succeeded
    await send(masterTgId,
      `✅ <b>Google Календарь подключён!</b>\n\n` +
      `Все подтверждённые записи будут автоматически появляться в вашем <b>основном Google Календаре</b>.\n\n` +
      `Если запись отменяется — событие удаляется из календаря автоматически. 💜`
    );

    res.send(`<html><body style="font-family:sans-serif;text-align:center;padding:40px">
      <h2>✅ Google Календарь подключён!</h2>
      <p>Вернитесь в Telegram — записи будут автоматически появляться в вашем <b>основном Google Календаре</b>.</p>
      <script>setTimeout(()=>window.close(),3000)</script>
    </body></html>`);
  } catch (e) {
    console.error("GCal callback error:", e.message);
    res.status(500).send("Auth failed: " + e.message);
  }
});

// POST /gcal/sync — manually sync a specific booking (called by prototype)
app.post("/gcal/sync", async (req, res) => {
  const { booking_id, master_tg_id } = req.body;
  if (!booking_id || !master_tg_id) return res.status(400).json({ error: "Missing booking_id or master_tg_id" });

  try {
    const { data: bk, error } = await db.from("bookings").select("*").eq("id", booking_id).single();
    if (error || !bk) return res.status(404).json({ error: "Booking not found" });

    const { data: m } = await db.from("masters").select("name").eq("id", bk.master_id).single();
    await pushToGcal(bk, master_tg_id, m?.name || "Мастер");
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ════════════════════════════════════════════════════════════
// ОБРАТНАЯ СИНХРОНИЗАЦИЯ: календарь → база
// ════════════════════════════════════════════════════════════
// Мастер удаляет событие в Google Календаре — запись должна отмениться,
// а клиент получить уведомление.
//
// Мгновенный push (events.watch) требует, чтобы домен приёмника был
// подтверждён в проекте Google. Бот живёт на *.up.railway.app — чужой
// домен, подтвердить нельзя. Поэтому опрашиваем сами: раз в 10 минут
// смотрим изменения за последние 15 (окна перекрываются, ничего не
// теряется), а повторная обработка безвредна — уже отменённые пропускаем.
//
// Когда появится свой поддомен (api.uspot.by → Railway), push можно
// включить поверх: обработчик /gcal/webhook уже написан и зовёт эту же
// функцию, опрос останется страховкой.

const GCAL_PULL_EVERY_MS  = 10 * 60 * 1000;
// Окно шире интервала с большим запасом: перекрытие ничего не стоит
// (повторная обработка — пустая операция), зато переживает перезапуск бота.
const GCAL_PULL_WINDOW_MS = 30 * 60 * 1000;

// Время события в минском календаре: "YYYY-MM-DD" + минуты от полуночи.
// Минск круглый год +03:00, поэтому пересчёт однозначный.
const minskParts = (dateTimeStr) => {
  const d = new Date(dateTimeStr);
  if (isNaN(d)) return null;
  // sv-SE даёт "YYYY-MM-DD HH:MM:SS" — удобный для разбора формат
  const s = d.toLocaleString("sv-SE", { timeZone: "Europe/Minsk" });
  const [date, time] = s.split(" ");
  const [h, m] = time.split(":").map(Number);
  return { date, min: h * 60 + m, hhmm: time.slice(0, 5) };
};
const minToHHMM = (m) =>
  `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

// Мастер подвинул событие в календаре. Возможны три исхода:
//  1) новое время свободно — принимаем, двигаем запись, уведомляем клиента;
//  2) занято — ставим в ближайший свободный блок и правим событие обратно,
//     чтобы календарь и база сошлись, обоим объясняем;
//  3) в этот день ничего не помещается — возвращаем событие на место.
const applyGcalMove = async (masterTgId, event, calendar, todayIso) => {
  const bookingId = event.extendedProperties?.private?.uspot_booking_id;
  const st = minskParts(event.start?.dateTime);
  const en = minskParts(event.end?.dateTime);
  if (!st || !en) return;

  const { data: bk } = await db.from("bookings").select("*").eq("id", bookingId).single();
  if (!bk) return;
  if (bk.status === "cancelled" || bk.status === "declined") return;
  if (bk.booked_date < todayIso) return;                 // прошедший визит не трогаем

  const curMin = (() => { const [h, m] = String(bk.booked_time || "0:0").split(":").map(Number);
                          return h * 60 + (m || 0); })();
  const curDur = +bk.duration_min || 60;
  let newDur = en.min - st.min;
  if (en.date !== st.date || newDur <= 0) newDur = curDur;   // через полночь — не поддерживаем

  // Ничего не изменилось (в том числе после нашей же правки) — выходим
  if (st.date === bk.booked_date && st.min === curMin && newDur === curDur) return;

  // Рабочие часы мастера в этот день недели (0 = понедельник)
  const jsDay = new Date(st.date + "T12:00:00").getDay();
  const dow = jsDay === 0 ? 6 : jsDay - 1;
  const { data: schedRows } = await db.from("master_schedule")
    .select("is_working, start_time, end_time")
    .eq("master_id", bk.master_id).eq("day_of_week", dow).limit(1);
  const schedRow = (schedRows || [])[0] || null;
  const works = schedRow?.is_working !== false;
  const toMin = (t) => { const [h, m] = String(t || "0:0").split(":").map(Number); return h * 60 + (m || 0); };
  const dayFrom = toMin(schedRow?.start_time || "09:00");
  const dayTo   = toMin(schedRow?.end_time   || "18:00");

  // Чужие записи этого мастера в этот день
  const { data: others } = await db.from("bookings")
    .select("id, booked_time, duration_min")
    .eq("master_id", bk.master_id).eq("booked_date", st.date)
    .neq("id", bookingId)
    .not("status", "in", "(cancelled,declined)");
  const busy = (others || []).map(o => ({ s: toMin(o.booked_time), e: toMin(o.booked_time) + (+o.duration_min || 60) }));
  const fits = (start) => start >= dayFrom && start + newDur <= dayTo &&
                          !busy.some(b => b.s < start + newDur && b.e > start);

  const revert = async (why) => {
    const s0 = `${bk.booked_date}T${String(bk.booked_time || "09:00:00").slice(0, 8)}`;
    const e0 = new Date(new Date(s0 + "+03:00").getTime() + curDur * 60000)
      .toLocaleString("sv-SE", { timeZone: "Europe/Minsk" }).replace(" ", "T");
    await calendar.events.patch({
      calendarId: bk.gcal_calendar_id || "primary", eventId: event.id,
      requestBody: { start: { dateTime: `${s0}+03:00`, timeZone: "Europe/Minsk" },
                     end:   { dateTime: `${e0}+03:00`, timeZone: "Europe/Minsk" } },
    });
    await send(masterTgId,
      `↩️ <b>Перенос не применён</b>\n\n` +
      `${bk.service_name || "Услуга"} — ${bk.client_name || "Клиент"}\n` +
      `Запись осталась на ${dateRu(bk.booked_date)}, ${timeShort(bk.booked_time)}.\n\n` +
      `${why}\n\nПеренесите через приложение — там видно свободные окна.`);
    console.log(`↩️ GCal move reverted for booking ${bookingId}: ${why}`);
  };

  if (!works) { await revert("В этот день вы не работаете."); return; }

  // Куда в итоге ставим
  let target = st.min, shifted = false;
  if (!fits(target)) {
    // Ищем ближайшее свободное окно: шаг 15 минут, сначала позже, потом раньше.
    // «Позже» первым — так запись встаёт сразу за занятым блоком.
    let found = null;
    for (let d = 15; d <= 12 * 60 && found === null; d += 15) {
      if (fits(st.min + d)) found = st.min + d;
      else if (fits(st.min - d)) found = st.min - d;
    }
    if (found === null) { await revert("В этот день нет свободного окна нужной длины."); return; }
    target = found; shifted = true;
  }

  const newTime = minToHHMM(target);
  const { error } = await db.from("bookings")
    .update({ booked_date: st.date, booked_time: newTime + ":00", duration_min: newDur })
    .eq("id", bookingId);
  if (error) { console.error("GCal move: не удалось обновить запись:", error.message); return; }

  if (shifted) {
    const s1 = `${st.date}T${newTime}:00`;
    const e1 = minToHHMM(target + newDur);
    await calendar.events.patch({
      calendarId: bk.gcal_calendar_id || "primary", eventId: event.id,
      requestBody: { start: { dateTime: `${s1}+03:00`, timeZone: "Europe/Minsk" },
                     end:   { dateTime: `${st.date}T${e1}:00+03:00`, timeZone: "Europe/Minsk" } },
    });
    await send(masterTgId,
      `⚠️ <b>Время занято — записал рядом</b>\n\n` +
      `${bk.service_name || "Услуга"} — ${bk.client_name || "Клиент"}\n` +
      `Вы поставили на ${st.hhmm}, там уже есть запись.\n` +
      `Перенёс на <b>${newTime}</b> — ближайшее свободное окно. Событие в календаре поправлено.`);
  }

  if (bk.client_telegram_id) {
    await sendWithKeyboard(bk.client_telegram_id,
      `📅 <b>Мастер перенёс запись</b>\n\n` +
      `💇 ${bk.service_name || "Услуга"}\n` +
      `Было: ${dateRu(bk.booked_date)}, ${timeShort(bk.booked_time)}\n` +
      `Стало: <b>${dateRu(st.date)}, ${newTime}</b>\n\n` +
      `Подходит новое время?`,
      [[{ text: "✅ Подходит", callback_data: `keep_${bookingId}` },
        { text: "📅 Другое время", callback_data: `reschedule_${bookingId}` }]],
      { booking_id: bookingId, kind: "moved_by_master" });
  }
  console.log(`📅 Booking ${bookingId} перенесён из календаря: ${bk.booked_date} ${timeShort(bk.booked_time)} → ${st.date} ${newTime}${shifted ? " (сдвинут)" : ""}`);
};

// Разбирает изменения календаря одного мастера начиная с sinceIso.
// Возвращает число отменённых записей.
const syncFromGcal = async (masterTgId, sinceIso) => {
  const auth = await getMasterOAuth2(masterTgId);
  if (!auth) return 0;
  const calendar = google.calendar({ version: "v3", auth });

  let events;
  try {
    ({ data: events } = await calendar.events.list({
      calendarId: "primary",
      updatedMin: sinceIso,
      singleEvents: true,
      showDeleted: true,
      maxResults: 250,
    }));
  } catch (e) {
    if (isDeadGrant(e)) { await dropDeadGrant(masterTgId, "чтение календаря"); return 0; }
    console.error(`GCal pull ${masterTgId}: ${e.message}`);
    return 0;
  }

  let cancelled = 0;
  const todayIso = new Date().toISOString().slice(0, 10);

  for (const event of events?.items || []) {
    const bookingId = event.extendedProperties?.private?.uspot_booking_id;
    if (!bookingId) continue;

    // ── Событие перенесли или растянули ──────────────────────────
    if (event.status !== "cancelled" && event.start?.dateTime) {
      try { await applyGcalMove(masterTgId, event, calendar, todayIso); }
      catch (e) { console.error(`GCal move ${bookingId}: ${e.message}`); }
      continue;
    }

    if (event.status !== "cancelled") continue;

    const { data: bk } = await db.from("bookings").select("*").eq("id", bookingId).single();
    if (!bk) continue;
    if (bk.status === "cancelled" || bk.status === "declined") continue;
    // Прошедший визит уже состоялся — удаление события в календаре
    // не должно задним числом отменять запись и слать клиенту извинения.
    if (bk.booked_date < todayIso) continue;

    const { error } = await db.from("bookings")
      .update({ status: "cancelled", cancel_reason: "master:gcal_delete" })
      .eq("id", bookingId);
    if (error) continue;

    if (bk.client_telegram_id) {
      await sendWithKeyboard(bk.client_telegram_id,
        `❌ <b>Запись отменена мастером</b>\n\n` +
        `💇 ${bk.service_name || "Услуга"}\n` +
        `📆 ${dateRu(bk.booked_date)}, ${timeShort(bk.booked_time)}\n\n` +
        `Выберите другую дату — записаться снова очень просто! 💜`,
        [[{ text: "📅 Записаться снова", web_app: { url: `${MINI_APP_URL}?startapp=m${bk.master_id}` } }]],
        { booking_id: bookingId, kind: "cancel_by_master" }
      );
    }
    cancelled++;
    console.log(`✅ Booking ${bookingId} cancelled — event deleted in GCal (${masterTgId})`);
  }
  return cancelled;
};

let gcalPullRunning = false;
const gcalPullSweep = async () => {
  if (!google || gcalPullRunning) return;
  gcalPullRunning = true;
  try {
    const { data: rows } = await db.from("master_gcal_tokens").select("master_telegram_id");
    if (!rows?.length) return;
    const since = new Date(Date.now() - GCAL_PULL_WINDOW_MS).toISOString();
    let total = 0;
    for (const r of rows) {
      total += await syncFromGcal(String(r.master_telegram_id), since);
    }
    if (total) console.log(`📅 GCal pull: отменено записей — ${total}`);
  } catch (e) {
    console.error("GCal pull sweep error:", e.message);
  } finally {
    gcalPullRunning = false;
  }
};

setTimeout(gcalPullSweep, 45 * 1000);
setInterval(gcalPullSweep, GCAL_PULL_EVERY_MS);

// POST /gcal/webhook — Google Calendar push notifications (when master edits/cancels)
app.post("/gcal/webhook", async (req, res) => {
  // Google дёргает этот адрес при изменении события. Разбор — той же
  // функцией, что и опрос, чтобы правила отмены не разъезжались.
  const channelId     = req.headers["x-goog-channel-id"];
  const resourceState = req.headers["x-goog-resource-state"];
  res.sendStatus(200); // отвечаем сразу, Google не ждёт обработки

  if (resourceState !== "exists" && resourceState !== "not_exists") return;
  if (!channelId) return;

  // channelId вида "uspot-{masterTgId}-{calId}"
  const parts = channelId.split("-");
  if (parts.length < 3 || parts[0] !== "uspot") return;
  const masterTgId = parts[1];

  console.log(`📅 GCal webhook: мастер ${masterTgId}, состояние ${resourceState}`);
  try {
    await syncFromGcal(masterTgId, new Date(Date.now() - 5 * 60 * 1000).toISOString());
  } catch (e) {
    console.error("GCal webhook processing error:", e.message);
  }
});

// GET /gcal/status?master_tg_id=XXX — check if master has connected GCal
app.get("/gcal/status", async (req, res) => {
  const { master_tg_id } = req.query;
  if (!master_tg_id) return res.status(400).json({ error: "Missing master_tg_id" });
  const { data } = await db.from("master_gcal_tokens")
    .select("updated_at").eq("master_telegram_id", String(master_tg_id)).single();
  res.json({ ok: true, connected: !!data, updated_at: data?.updated_at });
});

/* ── Отключение Google Календаря ───────────────────────────────────
   Раньше ручка верила адресу: DELETE /gcal/disconnect?master_tg_id=… —
   и всё. Любой, кто знает Telegram id мастера, отключал ему календарь:
   записи переставали попадать в расписание, а мастер узнавал об этом,
   придя на пустое место. Теперь личность берём из сессии.

   Свой календарь отключает любой: привязка хранится по Telegram id, и у
   клиента с мастером она одна на двоих. Чужой — только администратор
   салона, которому этот календарь по должности и принадлежит: экран
   салона шлёт Telegram салона, а он не равен Telegram администратора. */
const mayManageGcal = async (sessionTgId, targetTgId) => {
  if (String(sessionTgId) === String(targetTgId)) return true;
  const { data: mine, error } = await db.from("masters")
    .select("salon_id, salon_role").eq("telegram_user_id", String(sessionTgId));
  if (error) { console.error("Права на календарь:", error.message); return false; }
  const salonIds = (mine || [])
    .filter((r) => r.salon_role === "admin" && r.salon_id).map((r) => r.salon_id);
  if (!salonIds.length) return false;
  const { data: salons } = await db.from("masters")
    .select("telegram_user_id").in("id", salonIds);
  return (salons || []).some((s) => String(s.telegram_user_id || "") === String(targetTgId));
};

/* POST /gcal/disconnect { token, master_tg_id } — отключить календарь.
   Токен в теле, а не в адресе: адреса оседают в логах прокси и в referer.
   DELETE оставлен тем же обработчиком — старая вкладка получит 401 и
   честно скажет «войдите заново», а не отключит втихую чужое. */
const gcalDisconnect = async (req, res) => {
  const tgId = readSession(req.body?.token);
  if (!tgId) return res.status(401).json({ error: "not_authorized" });
  const target = String(req.body?.master_tg_id || tgId);
  if (!(await mayManageGcal(tgId, target))) {
    console.warn(`🚫 /gcal/disconnect: сессия ${tgId} просила чужой календарь ${target}`);
    return res.status(403).json({ error: "forbidden" });
  }
  const { error } = await db.from("master_gcal_tokens")
    .delete().eq("master_telegram_id", target);
  if (error) return res.status(500).json({ error: error.message });
  console.log(`📅 Календарь отключён: ${target} (сессия ${tgId})`);
  res.json({ ok: true, disconnected: true });
};
app.post("/gcal/disconnect", gcalDisconnect);
app.delete("/gcal/disconnect", gcalDisconnect);

// Delete any active polling/webhook then register new webhook, retrying on 409
const registerWebhook = async (botInstance, url, label, attempts = 5) => {
  for (let i = 0; i < attempts; i++) {
    try {
      await botInstance.deleteWebHook();
      await botInstance.setWebHook(url);
      console.log(`✅ ${label} webhook set: ${url}`);
      return;
    } catch (e) {
      if (i < attempts - 1) {
        console.warn(`⚠️  ${label} webhook attempt ${i + 1} failed (${e.message}), retrying in ${(i + 1) * 2}s…`);
        await new Promise(r => setTimeout(r, (i + 1) * 2000));
      } else {
        console.error(`❌ ${label} webhook setup failed after ${attempts} attempts: ${e.message}`);
      }
    }
  }
};

const server = app.listen(PORT, async () => {
  console.log(`🤖 Uspot bot HTTP server running on port ${PORT}`);
  console.log(`📅 Google Calendar: ${google && GCAL_CLIENT_ID ? "ENABLED" : "disabled (set GCAL_* env vars)"}`);

  await registerWebhook(bot, `${BOT_WEBHOOK_BASE}/webhook/main`, "Main bot");

  // Register /start in the bot command menu (tap / to see it)
  try {
    await bot.setMyCommands([{ command: "start", description: "Открыть Uspot" }]);
    console.log("✅ Bot commands registered");
  } catch (e) {
    console.warn("⚠️  setMyCommands failed:", e.message);
  }

  // Set the default Menu button for all chats (the ⊞ button next to the text field)
  try {
    await bot.setChatMenuButton({
      menu_button: { type: "web_app", text: "Uspot", web_app: { url: MINI_APP_URL } },
    });
    console.log("✅ Default Menu button set");
  } catch (e) {
    console.warn("⚠️  setChatMenuButton (default) failed:", e.message);
  }

  if (setFoundersWebhook) {
    const foundersBot = { deleteWebHook: deleteFoundersWebhook, setWebHook: setFoundersWebhook };
    await registerWebhook(foundersBot, `${BOT_WEBHOOK_BASE}/webhook/founders`, "Founders bot");
  }
});

const shutdown = async (signal) => {
  console.log(`\n[${signal}] Shutting down…`);
  server.close(() => { console.log("Bye!"); process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT",  () => shutdown("SIGINT"));
