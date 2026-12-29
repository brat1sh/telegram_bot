/**
 * Мониторинг Telegram-каналов для очереди 1.2 и своего адреса.
 *
 * Источники:
 *   cek_info — графики очередей, экстренные и аварийные отключения, адрес;
 *   zhv_rada — свой адрес и аварийные отключения электроэнергии (міськрада).
 *
 * Состояние — Durable Object (строгая согласованность), отдельный
 * last_seen для каждого канала. Проверки выполняются последовательно.
 *
 * Режимы (GET ?mode=...):
 *   status   — состояние по каналам, журнал отправок, возраст heartbeat
 *   ping     — лёгкая проверка живости для внешнего монитора
 *   probe    — проверка обработки ошибок Telegram (в несуществующий чат)
 *   dry      — показать, что было бы отправлено, без отправки и записи
 *   selftest — проверки фильтров на типовых формулировках
 *   peek     — текст конкретного поста: ?mode=peek&channel=cek_info&id=4448
 *   reset    — сбросить состояние (все каналы или ?channel=...)
 */

const SOURCES = [
  { channel: 'cek_info', rules: 'full' },      // очередь + адрес + экстренные
  { channel: 'zhv_rada', rules: 'address' },   // свой адрес + аварийные отключения
  { channel: 'evkdpua', rules: 'address' },    // свой адрес + аварийные отключения
];

const ICON = '⚡️';
const CALENDAR = '📅';
const QUEUE_NAME = '1.2';
const HEADER_SCHEDULE = 'Графік';
const HEADER_CHANGES = 'Зміни в черзі ' + QUEUE_NAME;
const HEADER_SCHEDULE_CANCELLED = 'Скасування графіка';
const HEADER_EMERGENCY = 'Екстрені відключення';
const HEADER_EMERGENCY_CANCELLED = 'Скасування екстрених відключень';
const HEADER_BLACKOUT = 'Аварійне відключення';
const HEADER_GVP_CANCELLED = 'Скасування графіків погодинних відключень';
const HEADER_GVP_APPLIED = 'Застосування графіків погодинних відключень';
const ADDRESS_TEXT = 'Михайла Грушевського 80';
const HEADER_ADDRESS = 'Ваша адреса — ' + ADDRESS_TEXT;
const HEADER_STREET = 'Ваша вулиця — Михайла Грушевського';

// --- Очередь -------------------------------------------------------------
// «1.2» / «1,2», но не «1.25»; дефисные варианты — только рядом со словом «черга».
const QUEUE_RES = [
  /1[.,]2\s*черг/u,
  /черг\p{L}*\s*1[.,]2/u,
  /1[.,]2(?![\d])/u,
  /1[-–]2\s*черг/u,
  /черг\p{L}*\s*1[-–]2/u,
];

// Графики всегда содержат интервалы времени. Без них упоминание «черги 1.2»
// в списке адресов («…відключатимуться за графіком черги 1.2») — не график.
const TIME_RANGE_ANY_RE =
  /(\d{1,2}[:.]\d{2}\s*[-–—]\s*\d{1,2}[:.]\d{2})|(\d{1,2}[:.]\d{2}\s*до\s*\d{1,2}[:.]\d{2})/u;

// --- Экстренные отключения ----------------------------------------------
// Только объявления, а не упоминания в инструкциях. Между прилагательным и
// словом «відключення» допускаем до трёх слов: «ЕКСТРЕНІ АВАРІЙНІ
// ВІДКЛЮЧЕННЯ», «екстрені графікові відключення».
const EMERGENCY_NOUN_RE = /(екстрен|аварійн|экстрен|аварийн)\p{L}*(?:\s+\p{L}+){0,3}\s+(відключен|обмежен|вимкнен)/gu;
const EMERGENCY_ACTION_RE = /(застосов|введен|впровадж|запровадж|скасуван|скасов|скасован|діють|тривають|почина|припин)\p{L}*/u;
const EMERGENCY_HEADLINE_CHARS = 15;
const EMERGENCY_ACTION_WINDOW = 60;

// --- Аварийные отключения электроэнергии ---------------------------------
// «Значна частина міста знеструмлена через технологічне порушення…» —
// это не «екстрені відключення» по команде Укренерго, а локальная авария.
// Слов про отключение может не быть вовсе, поэтому ловим признаки
// обесточивания: «знеструмлена», «без світла», «відсутнє електропостачання».
const BLACKOUT_RES = [
  /знеструмл\p{L}*/u,
  /без\s+(?:електроенерг\p{L}*|електропостачан\p{L}*|світл\p{L}*|напруг\p{L}*|струму)/u,
  /(?:відсутн\p{L}*|немає?|нема)\s+(?:електроенерг\p{L}*|електропостачан\p{L}*|світл\p{L}*|напруг\p{L}*)/u,
  /(?:електроенерг\p{L}*|електропостачан\p{L}*)\s+(?:відсутн\p{L}*|немає?|припинено|припинені|припинена|припинили|відключено|відключені|відключена|відключили)/u,
  /(?:відключен\p{L}*|обмежен\p{L}*)\s+(?:подач\p{L}*\s+)?(?:електроенерг\p{L}*|електропостачан\p{L}*|світл\p{L}*|напруг\p{L}*)/u,
  /(?:відключено|відключені|відключена|відключений|відключили|припинено|припинені|припинена|припинили)\s+(?:подач\p{L}*\s+)?(?:електроенерг\p{L}*|електропостачан\p{L}*|світл\p{L}*|напруг\p{L}*)/u,
  /аварійн\p{L}*\s+(?:\p{L}+\s+){0,2}відключен\p{L}*\s+(?:електроенерг\p{L}*|електропостачан\p{L}*|світл\p{L}*|напруг\p{L}*)/u,
  /(?:пошкоджен\p{L}*|обрив\p{L}*|аварі\p{L}*)(?:\s+\p{L}+){0,3}\s+(?:електромереж\p{L}*|електропостачан\p{L}*|електроліні\p{L}*|підстанц\p{L}*|ліні\p{L}*\s+електропередач\p{L}*)/u,
];

// Плановые и ремонтные работы — не авария: «у зв'язку з проведенням
// ремонтних робіт … буде припинено подачу електроенергії за адресами».
// Если в таком посте есть свой адрес, он всё равно уйдёт по правилу адреса.
const PLANNED_WORK_RE = /(?:планов\p{L}*|ремонтн\p{L}*\s+робіт)/u;
const EMERGENCY_WORD_RE = /(?:аварійн|екстрен)\p{L}*/u;

// --- Режим ГПВ -----------------------------------------------------------
// Объявления «застосовується / скасовується ГРАФІК ПОГОДИННИХ ВІДКЛЮЧЕНЬ
// до окремого розпорядження» касаются всех очередей сразу, поэтому их шлём
// независимо от номера очереди и адреса.
const GVP_PHRASE_RE = /графік\p{L}*(?:\s+\p{L}+){0,3}\s+погодинних\s+відключень/gu;
const GVP_APPLY_RE = /(застос|введен|ввод|запровадж|відновл|поверта)/u;
const GVP_CANCEL_RE = /(скасуван|скасов|припин|призупин|не\s+ді[єю]|недійсн)/u;
const GVP_WINDOW = 60;

// --- Город ---------------------------------------------------------------
const CITY_NAME = 'Жовті Води';
const CITY_RE = /жовт\p{L}*\s+вод\p{L}*|желт\p{L}*\s+вод\p{L}*/u;
const REGION_RES = [
  /всій\s+області/u,
  /всієї\s+області/u,
  /по\s+всій\s+області/u,
  /в\s+межах\s+області/u,
  /дніпропетровськ\p{L}*\s+област/u,
];
// Заглавная буква названия города обязательна, иначе «міста знеструмлена»
// принималось бы за упоминание города.
const ANY_CITY_RE = /(?:[Мм]\.|[Мм]іст[оаі]|[Гг]ород[ае]?)\s*[А-ЯІЇЄҐA-Z]/;

// --- Адрес ---------------------------------------------------------------
// Дом 80 считается совпавшим и при точном номере, и внутри диапазона
// («Михайла Грушевського, 24-80»). Диапазон ищется в пределах одного
// перечисления — до «;» или конца строки.
const ADDRESS_STREET_RE = /грушев\p{L}*[^\n;]{0,80}/gu;
const ADDRESS_HOUSE = 80;

// Где заканчивается перечисление домов по нашей улице: другая улица,
// «сьогодні/завтра», слово про приостановку.
const ADDRESS_SEGMENT_STOP_RE = /сьогодні|завтра|тимчасово|вул\.|вулиц|пров\.|просп\.|бульв|blvd/u;

// --- Прочее --------------------------------------------------------------
const MONTHS = ['січня', 'лютого', 'березня', 'квітня', 'травня', 'червня',
  'липня', 'серпня', 'вересня', 'жовтня', 'листопада', 'грудня'];
const DATE_RE = new RegExp('(\\d{1,2})\\s+(' + MONTHS.join('|') + ')', 'i');
const HEADLINE_CHARS = 250;
const CANCEL_STEMS = ['скасуван', 'скасов'];
const CHANGES_RE = /змін(?:и|ах|ами|ам)/u;
const MAX_LEN = 4000;
const LOG_LIMIT = 20;

// Защита от повторов: если такой же текст уже уходил, второй раз не шлём.
// Внутри одного канала хватит 48 часов, а репост из другого канала может
// прийти позже (например, 4621 → 19850 пришёл через 51,5 часа) — между
// каналами помним 7 дней.
const SIGNATURE_WINDOW_HOURS = 48;
const CROSS_CHANNEL_WINDOW_HOURS = 168;
const RECENT_LIMIT = 200;

// --- Надёжность ----------------------------------------------------------
const FETCH_TIMEOUT_MS = 10000;        // загрузка страницы канала
const TELEGRAM_TIMEOUT_MS = 10000;     // запрос к Telegram API
const MAX_SEND_ATTEMPTS = 5;           // после стольких неудач пост пропускаем
const FAILURE_TTL_HOURS = 24;          // сколько помним счётчики неудач
const HEARTBEAT_MINUTES = 5;           // как часто обновляем метку живости

// Отслеживание правок: помним подпись отправленного текста и сравниваем
// её при следующих запусках. Веб-версия канала не отдаёт признак правки,
// поэтому единственный надёжный способ — сравнение содержимого.
const EDITS_TTL_HOURS = 48;
const SENT_POSTS_LIMIT = 40;

const PAGE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept-Language': 'uk,ru;q=0.9,en;q=0.8',
};

const stateKey = (channel) => 'last_seen:' + channel;

export class Checker {
  constructor(state, env) {
    this.storage = state.storage;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const mode = url.searchParams.get('mode') || 'check';
    const only = url.searchParams.get('channel');

    if (mode === 'status') {
      const sources = {};
      for (const source of SOURCES) {
        sources[source.channel] = {
          last_seen: await this.getLastSeen(source.channel),
          rules: source.rules,
        };
      }
      const log = (await this.storage.get('sent_log')) || [];
      const lastRun = Number((await this.storage.get('last_run_at_ms')) || 0);
      const failures = (await this.storage.get('failures')) || {};
      const tracked = (await this.storage.get('sent_posts')) || [];
      return Response.json({
        ok: true,
        sources,
        sent_log: log,
        last_run_at: lastRun ? new Date(lastRun).toISOString() : null,
        last_run_age_seconds: lastRun ? Math.round((Date.now() - lastRun) / 1000) : null,
        pending_failures: Object.keys(failures).length,
        tracked_posts: tracked.length,
      });
    }

    // Лёгкая проверка для внешнего монитора: ничего не читает и не пишет.
    if (mode === 'ping') {
      return Response.json({ ok: true, ts: new Date().toISOString() });
    }

    // Проверка обработки ошибок Telegram: отправка на заведомо неверный chat_id.
    if (mode === 'probe') {
      const result = await sendTelegram(this.env, '⚡️ Проверка', '0');
      return Response.json({ ok: true, probe: result });
    }

    if (mode === 'reset') {
      for (const source of SOURCES) {
        if (!only || only === source.channel) {
          await this.storage.delete(stateKey(source.channel));
        }
      }
      return Response.json({ ok: true, reset: true, channel: only || 'all' });
    }

    if (mode === 'selftest') {
      const { filters, signatures, headers, edits, blocks, duplicates, schedules } = selftest();
      return Response.json({ ok: true, results: filters, signatures, headers, edits, blocks, duplicates, schedules });
    }

    if (mode === 'peek') {
      const channel = only || SOURCES[0].channel;
      const id = Number(url.searchParams.get('id') || 0);
      const html = await fetchPage(channel);
      if (!html) return Response.json({ ok: false, error: 'страница недоступна' });
      const pos = findPositions(html, channel).find((p) => p.id === id);
      if (!pos) return Response.json({ ok: false, error: 'пост не найден' });

      const text = extractText(html, pos.start, pos.end);
      const source = SOURCES.find((s) => s.channel === channel) || SOURCES[0];
      const kind = matchForSource(source, text);
      const header = kind ? buildHeader(text, kind) : '';
      const message = kind
        ? buildMessage({ id, text }, header, channel, kind)
        : text;

      return Response.json({ ok: true, channel, id, text, kind, header, message });
    }

    const results = [];
    for (const source of SOURCES) {
      if (only && only !== source.channel) continue;
      try {
        results.push(await this.checkSource(source, mode));
      } catch (e) {
        // Сбой одного канала не должен отменять проверку остальных.
        results.push({
          channel: source.channel,
          ok: false,
          error: maskToken(String((e && e.message) || e), this.env.BOT_TOKEN),
        });
      }
    }
    return Response.json({ ok: true, results });
  }

  async isDuplicate(signature, channel) {
    const recent = (await this.storage.get('recent_hashes')) || [];
    return isDuplicateEntry(recent, signature, channel);
  }

  async rememberSignature(signature, channel, id) {
    const recent = (await this.storage.get('recent_hashes')) || [];
    recent.push({ h: signature, channel, id, at: new Date().toISOString() });
    const cutoff = Date.now() - CROSS_CHANNEL_WINDOW_HOURS * 3600 * 1000;
    const fresh = recent
      .filter((r) => Date.parse(r.at) >= cutoff)
      .slice(-RECENT_LIMIT);
    await this.storage.put('recent_hashes', fresh);
  }

  async isScheduleDuplicate(key, channel) {
    const recent = (await this.storage.get('recent_schedules')) || [];
    return isDuplicateEntry(recent, key, channel);
  }

  async rememberSchedule(key, channel, id) {
    const recent = (await this.storage.get('recent_schedules')) || [];
    recent.push({ h: key, channel, id, at: new Date().toISOString() });
    const cutoff = Date.now() - CROSS_CHANNEL_WINDOW_HOURS * 3600 * 1000;
    const fresh = recent
      .filter((r) => Date.parse(r.at) >= cutoff)
      .slice(-RECENT_LIMIT);
    await this.storage.put('recent_schedules', fresh);
  }

  async rememberSentPost(channel, id, signature) {
    const all = (await this.storage.get('sent_posts')) || [];
    const other = all.filter((e) => !(e.channel === channel && e.id === id));
    other.push({ channel, id, sig: signature, at: new Date().toISOString() });
    const cutoff = Date.now() - EDITS_TTL_HOURS * 3600 * 1000;
    const fresh = other
      .filter((e) => Date.parse(e.at) >= cutoff)
      .slice(-SENT_POSTS_LIMIT);
    await this.storage.put('sent_posts', fresh);
  }

  async checkEdits(source, html, positions, mode) {
    const all = (await this.storage.get('sent_posts')) || [];
    const now = Date.now();
    const ttl = EDITS_TTL_HOURS * 3600 * 1000;
    const relevant = all.filter(
      (e) => e.channel === source.channel && now - Date.parse(e.at) < ttl
    );
    if (!relevant.length) return [];

    const byId = new Map(positions.map((p) => [p.id, p]));
    const updates = [];
    let dirty = false;

    for (const entry of relevant) {
      const pos = byId.get(entry.id);
      if (!pos) continue; // пост уже ушёл из ленты — правку не увидим

      const text = extractText(html, pos.start, pos.end);
      const signature = signatureOf(text);
      if (signature === entry.sig) continue;

      entry.sig = signature;
      dirty = true;

      const kind = matchForSource(source, text);
      if (!kind) continue; // после правки пост больше не подходит под правила

      const header = buildUpdateHeader(buildHeader(text, kind));
      const message = buildMessage({ id: pos.id, text }, header, source.channel, kind);

      if (mode === 'dry') {
        updates.push({ channel: source.channel, id: pos.id, header });
        continue;
      }

      const res = await sendTelegram(this.env, message);
      if (!res.ok) {
        await this.bumpFailure(source.channel, pos.id);
        continue;
      }

      await this.clearFailure(source.channel, pos.id);
      const scheduleKey = queueScheduleKey(text, kind);
      if (scheduleKey) {
        await this.rememberSchedule(scheduleKey, source.channel, pos.id);
      }
      updates.push({ channel: source.channel, id: pos.id, header });

      const log = (await this.storage.get('sent_log')) || [];
      log.push({
        channel: source.channel,
        id: pos.id,
        at: new Date().toISOString(),
        header,
        edited: true,
      });
      await this.storage.put('sent_log', log.slice(-LOG_LIMIT));
    }

    if (dirty && mode !== 'dry') {
      const cutoff = Date.now() - ttl;
      const fresh = all
        .filter((e) => Date.parse(e.at) >= cutoff)
        .slice(-SENT_POSTS_LIMIT);
      await this.storage.put('sent_posts', fresh);
    }

    return updates;
  }

  async touchHeartbeat() {
    const now = Date.now();
    const last = Number((await this.storage.get('last_run_at_ms')) || 0);
    if (now - last >= HEARTBEAT_MINUTES * 60 * 1000) {
      await this.storage.put('last_run_at_ms', now);
    }
  }

  async bumpFailure(channel, id) {
    const key = channel + ':' + id;
    const all = (await this.storage.get('failures')) || {};
    const now = Date.now();
    const entry = all[key] || { n: 0, at: now };
    entry.n += 1;
    entry.at = now;
    all[key] = entry;

    // Старые счётчики не копим.
    const ttl = FAILURE_TTL_HOURS * 3600 * 1000;
    for (const k of Object.keys(all)) {
      if (now - all[k].at > ttl) delete all[k];
    }

    await this.storage.put('failures', all);
    return entry.n;
  }

  async clearFailure(channel, id) {
    const key = channel + ':' + id;
    const all = (await this.storage.get('failures')) || {};
    if (key in all) {
      delete all[key];
      await this.storage.put('failures', all);
    }
  }

  async getLastSeen(channel) {
    const key = stateKey(channel);
    let value = await this.storage.get(key);
    if (value === undefined && channel === SOURCES[0].channel) {
      // Совместимость с прежним состоянием, когда канал был один.
      const legacy = await this.storage.get('last_seen');
      if (legacy !== undefined) {
        await this.storage.put(key, legacy);
        value = legacy;
      }
    }
    return Number(value || 0);
  }

  async checkSource(source, mode) {
    if (mode !== 'dry') await this.touchHeartbeat();

    const html = await fetchPage(source.channel);
    if (!html) return { channel: source.channel, ok: false, error: 'страница недоступна' };

    const positions = findPositions(html, source.channel);
    if (!positions.length) {
      return { channel: source.channel, ok: false, error: 'посты не найдены' };
    }

    const newest = positions[positions.length - 1].id;
    const stored = await this.getLastSeen(source.channel);

    if (!stored && mode !== 'dry') {
      await this.storage.put(stateKey(source.channel), newest);
      return { channel: source.channel, ok: true, first_run: true, newest };
    }

    const fresh = positions.filter((p) => p.id > stored);

    const sent = [];
    const failed = [];
    const skipped = [];

    for (const pos of fresh) {
      const text = extractText(html, pos.start, pos.end);
      const kind = matchForSource(source, text);
      if (!kind) continue;

      const signature = signatureOf(text);
      const duplicate = await this.isDuplicate(signature, source.channel);
      if (duplicate) {
        skipped.push({ channel: source.channel, id: pos.id, reason: 'повтор' });
        continue;
      }

      // «Графік на 29 ГРУДНЯ» и «Зміни в черзі 1.2 на 29 ГРУДНЯ» могут
      // содержать одинаковые часы для нашей очереди, хотя тексты постов
      // разные (изменения в других очередях). Второй раз не шлём.
      const scheduleKey = queueScheduleKey(text, kind);
      if (scheduleKey && await this.isScheduleDuplicate(scheduleKey, source.channel)) {
        skipped.push({
          channel: source.channel,
          id: pos.id,
          reason: 'такой же график уже отправлялся',
        });
        continue;
      }

      const header = buildHeader(text, kind);
      const message = buildMessage({ id: pos.id, text }, header, source.channel, kind);

      if (mode === 'dry') {
        sent.push({ channel: source.channel, id: pos.id, header });
        continue;
      }

      const ok = await sendTelegram(this.env, message);
      if (!ok.ok) {
        const attempts = await this.bumpFailure(source.channel, pos.id);
        if (attempts >= MAX_SEND_ATTEMPTS) {
          // Пост стабильно не отправляется (например, чат недоступен):
          // пропускаем его, чтобы не блокировать канал навсегда.
          await this.clearFailure(source.channel, pos.id);
          skipped.push({
            channel: source.channel,
            id: pos.id,
            reason: `пропущен после ${attempts} попыток: ${ok.description}`,
          });
        } else {
          failed.push(pos.id);
        }
        continue;
      }

      await this.clearFailure(source.channel, pos.id);

      await this.rememberSignature(signature, source.channel, pos.id);
      if (scheduleKey) {
        await this.rememberSchedule(scheduleKey, source.channel, pos.id);
      }
      await this.rememberSentPost(source.channel, pos.id, signature);
      sent.push({ channel: source.channel, id: pos.id, header });
      const log = (await this.storage.get('sent_log')) || [];
      log.push({ channel: source.channel, id: pos.id, at: new Date().toISOString(), header });
      await this.storage.put('sent_log', log.slice(-LOG_LIMIT));
    }

    if (mode !== 'dry') {
      let target = newest;
      if (failed.length) target = Math.min(...failed) - 1;
      if (target > stored) await this.storage.put(stateKey(source.channel), target);
    }

    // Правки уже отправленных постов проверяем после новых: состояние
    // последнего поста они не меняют.
    const updated = await this.checkEdits(source, html, positions, mode);

    return {
      channel: source.channel, ok: true, newest, last_seen: stored,
      new_posts: fresh.length, sent, failed, skipped, updated,
    };
  }
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(run(env, '?mode=check'));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    return run(env, url.search || '?mode=status');
  },
};

async function run(env, search) {
  const stub = env.CHECKER.get(env.CHECKER.idFromName('cek'));
  try {
    return await stub.fetch('https://do/run' + search);
  } catch (e) {
    return Response.json({ ok: false, error: String(e) }, { status: 500 });
  }
}

async function fetchPage(channel) {
  try {
    const res = await fetch('https://t.me/s/' + channel, {
      headers: PAGE_HEADERS,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return await res.text();
  } catch (e) {
    console.log('fetch_error', channel, maskToken(String(e), ''));
    return null;
  }
}

function findPositions(html, channel) {
  const marker = 'data-post="' + channel + '/';
  const found = [];
  let from = 0;
  while (true) {
    const at = html.indexOf(marker, from);
    if (at === -1) break;
    const rest = html.slice(at + marker.length, at + marker.length + 12);
    const m = rest.match(/^(\d+)/);
    from = at + marker.length;
    if (!m) continue;
    const id = Number(m[1]);
    if (found.some((p) => p.id === id)) continue;
    found.push({ id, start: at });
  }
  found.sort((a, b) => a.id - b.id);
  for (let i = 0; i < found.length - 1; i++) found[i].end = found[i + 1].start;
  if (found.length) {
    const last = found[found.length - 1];
    last.end = Math.min(html.length, last.start + 20000);
  }
  return found;
}

function extractText(html, start, end) {
  const chunk = html.slice(start, end);
  const m = chunk.match(/class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/);
  if (!m) return '';
  let s = m[1].replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
  s = unescapeHtml(s);

  // Пустые строки сохраняем: ими в исходном посте разделены абзацы.
  const lines = [];
  for (const raw of s.split('\n')) {
    const line = raw.trim();
    if (line === '') {
      if (lines.length && lines[lines.length - 1] !== '') lines.push('');
    } else {
      lines.push(line);
    }
  }
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}

function unescapeHtml(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

// --- Подпись содержимого (защита от репостов) ---------------------------
// Служебные строки вроде «Джерело: …» и призывы подписаться отбрасываем,
// пунктуацию и ссылки убираем — остаётся текст, по которому и сравниваем.
const NOISE_LINE_RE = /^(джерело|источник|підписуйтесь|подписывайтесь|посилання|ссылка|t\.me|@)/i;

function normalizeForSignature(text) {
  return text
    .split('\n')
    .filter((line) => !NOISE_LINE_RE.test(line.trim()))
    .join('\n')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function signatureOf(text) {
  const normalized = normalizeForSignature(text);
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16) + ':' + normalized.length;
}

// Считается ли запись recent_hashes дублем: внутри одного канала окно
// SIGNATURE_WINDOW_HOURS, между разными каналами (репост) —
// CROSS_CHANNEL_WINDOW_HOURS.
function isDuplicateEntry(recent, signature, channel, now = Date.now()) {
  return (recent || []).some((r) => {
    if (r.h !== signature) return false;
    const ageMs = now - Date.parse(r.at);
    const windowHours = r.channel === channel
      ? SIGNATURE_WINDOW_HOURS
      : CROSS_CHANNEL_WINDOW_HOURS;
    return ageMs < windowHours * 3600 * 1000;
  });
}

// Подпись графика для нашей очереди: дата + набор интервалов. Не зависит от
// формулировки поста («Графік» / «Зміни в черзі 1.2») и от порядка интервалов.
// Для отмены и постов без даты/блока возвращает null — их сравниваем как раньше.
function normalizeQueueTime(token) {
  const m = token.match(/^(\d{1,2})[:.](\d{2})\s*[-–—]\s*(\d{1,2})[:.](\d{2})$/u);
  if (!m) return token.replace(/\s+/g, '');
  const pad = (v) => v.padStart(2, '0');
  return `${pad(m[1])}:${m[2]}-${pad(m[3])}:${m[4]}`;
}

function queueScheduleKey(text, kind) {
  if (kind !== 'queue') return null;
  const headline = text.slice(0, HEADLINE_CHARS).toLowerCase();
  if (CANCEL_STEMS.some((stem) => headline.includes(stem))) return null;

  const date = DATE_RE.exec(text.slice(0, HEADLINE_CHARS)) || DATE_RE.exec(text);
  if (!date) return null;

  const block = extractQueueBlock(text, QUEUE_NAME);
  if (!block) return null;

  const times = block
    .split('\n')
    .map((line) => line.replace(/^[^\d]+/u, '').trim())
    .filter(Boolean)
    .map(normalizeQueueTime)
    .sort();
  if (!times.length) return null;

  return `${Number(date[1])} ${date[2].toLowerCase()}|${times.join(',')}`;
}

function addressStatus(text) {
  const low = text.toLowerCase();
  ADDRESS_STREET_RE.lastIndex = 0;
  let m;
  let streetOnly = false;

  while ((m = ADDRESS_STREET_RE.exec(low)) !== null) {
    let segment = m[0];
    const cut = segment.search(ADDRESS_SEGMENT_STOP_RE);
    if (cut > 0) segment = segment.slice(0, cut);

    const numbers = segment.match(/\d{1,4}(?:\s*[-–]\s*\d{1,4})?/g) || [];
    if (!numbers.length) {
      // Улица без номеров — считаем, что объявление про всю улицу.
      streetOnly = true;
      continue;
    }

    for (const token of numbers) {
      const parts = token.split(/[-–]/).map((p) => Number(p.trim()));
      if (parts.length === 1 && parts[0] === ADDRESS_HOUSE) return 'address';
      if (parts.length === 2 && parts[0] <= ADDRESS_HOUSE && ADDRESS_HOUSE <= parts[1]) {
        return 'address';
      }
    }
  }

  return streetOnly ? 'street' : null;
}

function findMatch(text) {
  const low = text.toLowerCase();

  if (TIME_RANGE_ANY_RE.test(low) && QUEUE_RES.some((re) => re.test(low))) {
    return 'queue';
  }

  // Адрес: свой город (или город не указан вообще), иначе чужая улица.
  const addr = addressStatus(text);
  if (addr && (CITY_RE.test(low) || !ANY_CITY_RE.test(text))) return addr;

  if (isEmergencyAnnouncement(low)) {
    if (CITY_RE.test(low)) return 'emergency_city';
    if (REGION_RES.some((re) => re.test(low))) return 'emergency_region';
    if (!ANY_CITY_RE.test(text)) return 'emergency_region';
    return null;
  }

  const gvp = gvpStatus(low);
  if (gvp) return gvp;

  return blackoutStatus(text);
}

// Локальная авария с обесточиванием: свой город, вся область или без города.
// Объявления по чужому городу (Дніпро, Павлоград) пропускаем.
function blackoutStatus(text) {
  const low = text.toLowerCase();
  if (PLANNED_WORK_RE.test(low) && !EMERGENCY_WORD_RE.test(low)) return null;
  if (!BLACKOUT_RES.some((re) => re.test(low))) return null;
  if (CITY_RE.test(low)) return 'blackout_city';
  if (REGION_RES.some((re) => re.test(low))) return 'blackout_region';
  if (!ANY_CITY_RE.test(text)) return 'blackout_region';
  return null;
}

// Для каналов с правилом «только адрес» дополнительно ловим аварийные
// отключения электроэнергии: они важны всем жителям города.
function matchForSource(source, text) {
  if (source.rules === 'address') {
    return addressStatus(text) || blackoutStatus(text);
  }
  return findMatch(text);
}

function gvpStatus(low) {
  GVP_PHRASE_RE.lastIndex = 0;
  let phrase;
  while ((phrase = GVP_PHRASE_RE.exec(low)) !== null) {
    const before = low.slice(Math.max(0, phrase.index - GVP_WINDOW), phrase.index);
    const after = low.slice(
      phrase.index + phrase[0].length,
      phrase.index + phrase[0].length + GVP_WINDOW
    );
    const context = before + ' ' + after;
    if (GVP_CANCEL_RE.test(context)) return 'gvp_cancelled';
    if (GVP_APPLY_RE.test(context)) return 'gvp_applied';
  }
  return null;
}

function isEmergencyAnnouncement(low) {
  EMERGENCY_NOUN_RE.lastIndex = 0;
  let phrase;
  while ((phrase = EMERGENCY_NOUN_RE.exec(low)) !== null) {
    if (phrase.index < EMERGENCY_HEADLINE_CHARS) return true;

    const before = low.slice(
      Math.max(0, phrase.index - EMERGENCY_ACTION_WINDOW),
      phrase.index
    );
    if (EMERGENCY_ACTION_RE.test(before)) return true;

    const afterStart = phrase.index + phrase[0].length;
    const after = low.slice(afterStart, afterStart + EMERGENCY_ACTION_WINDOW);
    if (EMERGENCY_ACTION_RE.test(after)) return true;
  }
  return false;
}

function buildHeader(postText, kind) {
  const headline = postText.slice(0, HEADLINE_CHARS).toLowerCase();
  const cancelled = CANCEL_STEMS.some((stem) => headline.includes(stem));

  if (kind === 'gvp_cancelled') return `${ICON} ${HEADER_GVP_CANCELLED}`;
  if (kind === 'gvp_applied') return `${ICON} ${HEADER_GVP_APPLIED}`;

  if (kind === 'blackout_city' || kind === 'blackout_region') {
    const scope = kind === 'blackout_city' ? CITY_NAME : 'вся область';
    return `${ICON} ${HEADER_BLACKOUT} — ${scope}`;
  }

  if (kind === 'queue' || kind === 'address' || kind === 'street') {
    let header = HEADER_SCHEDULE;
    if (kind === 'address') header = HEADER_ADDRESS;
    else if (kind === 'street') header = HEADER_STREET;
    else if (cancelled) header = HEADER_SCHEDULE_CANCELLED;
    else if (CHANGES_RE.test(headline)) header = HEADER_CHANGES;

    const m = DATE_RE.exec(postText.slice(0, HEADLINE_CHARS)) || DATE_RE.exec(postText);
    const date = m ? ` на ${m[1]} ${m[2].toUpperCase()} ${CALENDAR}` : '';
    return `${ICON} ${header}${date}`;
  }

  const base = cancelled ? HEADER_EMERGENCY_CANCELLED : HEADER_EMERGENCY;
  const scope = kind === 'emergency_city' ? CITY_NAME : 'вся область';
  return `${ICON} ${base} — ${scope}`;
}

function buildUpdateHeader(header) {
  return header + ' (оновлено)';
}

// --- Выжимка по своей очереди -------------------------------------------
// В графиках перечислены все очереди, а нужна одна. Достаём блок своей:
// «🔹 Черга 1.2» и следующие за ним интервалы времени.
const TIME_LINE_RE = /^\d{1,2}[:.]\d{2}\s*[-–—]\s*\d{1,2}[:.]\d{2}$/u;
const NEXT_QUEUE_RE = /^(?:черга\s*)?\d[.,]\d\b/u;

function normalizeQueueLine(line) {
  return line.toLowerCase().replace(/^[^\p{L}\d]+/u, '').trim();
}

function extractQueueBlock(text, target = QUEUE_NAME) {
  return extractQueueList(text, target) || extractQueueProse(text, target);
}

// Формат «по предложениям»: «з 00:00 до 04:00 застосовуються відключення
// черг 1.2 та 2.2» — время стоит перед названием очереди.
function extractQueueProse(text, target) {
  const targetRe = new RegExp(
    '(?:^|[^\\d])' + target.replace('.', '[.,]') + '(?!\\d)',
    'u'
  );
  const timeRe = /(?:з\s*)?(\d{1,2}[:.]\d{2})\s*(?:до|[-–—])\s*(\d{1,2}[:.]\d{2})/gu;

  const sentences = text
    .split(/(?<=[.!?])\s+|\n+/u)
    .map((s) => s.trim())
    .filter(Boolean);

  const times = [];
  for (const sentence of sentences) {
    if (!targetRe.test(sentence.toLowerCase())) continue;
    timeRe.lastIndex = 0;
    let m;
    while ((m = timeRe.exec(sentence)) !== null) {
      times.push(`${m[1]}-${m[2]}`);
    }
  }

  if (!times.length) return null;
  // Заголовок уже содержит номер очереди — здесь только время.
  return times.map((t) => `🔴 ${t}`).join('\n');
}

function extractQueueList(text, target = QUEUE_NAME) {
  const targetRe = new RegExp(
    '^(?:черга\\s*)?' + target.replace('.', '[.,]') + '\\b',
    'u'
  );
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);

  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (targetRe.test(normalizeQueueLine(lines[i]))) {
      start = i;
      break;
    }
  }
  if (start === -1) return null;

  const times = [];

  // Время может стоять в самой строке: «Черга 1.2: 15:00-23:30»
  const inline = normalizeQueueLine(lines[start]).split(':').slice(1).join(':').trim();
  if (inline) {
    inline.split(/[,;]/).map((s) => s.trim()).filter(Boolean).forEach((part) => {
      if (TIME_LINE_RE.test(part)) times.push(part);
    });
  }

  for (let i = start + 1; i < lines.length; i++) {
    const norm = normalizeQueueLine(lines[i]);
    if (NEXT_QUEUE_RE.test(norm)) break;

    if (TIME_LINE_RE.test(norm)) {
      times.push(norm);
      continue;
    }

    const parts = norm.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
    if (parts.length && parts.every((p) => TIME_LINE_RE.test(p))) {
      times.push(...parts);
      continue;
    }

    if (times.length) break; // после интервалов пошёл посторонний текст
  }

  if (!times.length) return null;

  // Заголовок уже содержит номер очереди — здесь только время.
  return times.map((t) => `🔴 ${t}`).join('\n');
}

function buildMessage(post, header, channel, kind) {
  let body = post.text;
  if (kind === 'queue') {
    const block = extractQueueBlock(post.text, QUEUE_NAME);
    if (block) body = block;
  }

  const url = `https://t.me/${channel}/${post.id}`;
  const text = `${header}\n\n${body}\n\n${url}`;
  if (text.length <= MAX_LEN) return text;

  const tail = `\n\n${url}`;
  const head = `${header}\n\n`;
  const keep = MAX_LEN - head.length - tail.length - 2;
  return `${head}${body.slice(0, Math.max(keep, 0)).trim()}\n…${tail}`;
}

async function sendTelegram(env, text, chatId) {
  const target = chatId || env.CHAT_ID;
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: target, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });

    if (res.ok) return { ok: true };

    let description = '';
    try {
      const body = JSON.parse(await res.text());
      description = body && body.description ? body.description : '';
    } catch (e) {
      description = '';
    }
    return {
      ok: false,
      status: res.status,
      description: maskToken(description.slice(0, 200) || 'без описания', env.BOT_TOKEN),
    };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      description: maskToken(String((e && e.message) || e).slice(0, 200), env.BOT_TOKEN),
    };
  }
}

function maskToken(text, token) {
  if (!token) return text;
  return String(text).split(token).join('<BOT_TOKEN>');
}

// Проверка фильтров (?mode=selftest).
const SELFTEST_CASES = [
  ['🔹 Черга 1.2\n08:00-12:00', 'queue'],
  ['1.2\n00:00-01:00', 'queue'],
  ['Шановні споживачі м. ДНІПРО! Застосовуються ЕКСТРЕНІ ВІДКЛЮЧЕННЯ!', null],
  ['Шановні мешканці м. ЖОВТІ ВОДИ! Застосовуються ЕКСТРЕНІ ВІДКЛЮЧЕННЯ!', 'emergency_city'],
  ['м. Жовті Води: скасовуються ЕКСТРЕНІ відключення', 'emergency_city'],
  ['Шановні споживачі! Застосовуються ЕКСТРЕНІ ВІДКЛЮЧЕННЯ!', 'emergency_region'],
  ['Алгоритм дій. Можливі блекаути, екстрені відключення та аварійні ситуації.', null],
  ['Увага! Екстрені відключення!', 'emergency_region'],
  ['Протягом 1-2 годин подачу відновлять.', null],
  ['Планові роботи у м. ЖОВТІ ВОДИ за адресами: вул. М. Грушевського, 80', 'address'],
  ['Планові роботи у м. ДНІПРО за адресами: вул. Грушевського, 80', null],
  ['вул. Михайла Грушевського 805', null],
  ['Відключені будинки: Авангардна, 123-131; Михайла Грушевського, 24-80; Ярослава Мудрого, 1-15', 'address'],
  ['Відключені будинки: Михайла Грушевського, 2-8; Стовби, 2-6', null],
  ['Відключені будинки: Михайла Грушевського, 8, 80, 82', 'address'],
  ['Аварія по вул. Михайла Грушевського, 80, сьогодні, 2 грудня, тимчасово призупинено водопостачання', 'address'],
  ['Аварія по вул. Михайла Грушевського, сьогодні, 2 грудня, тимчасово призупинено водопостачання', 'street'],
  ['Аварія по вул. Михайла Грушевського, 12, та вул. Соборна, 80, сьогодні тимчасово', null],
  ['Аварія по вул. Паркова, 11, сьогодні тимчасово призупинено водопостачання', null],
  ['📢 Шановні споживачі ‼️ Повідомляємо, що за командою диспетчерського центру НЕК "Укренерго" скасовуються ЕКСТРЕНІ АВАРІЙНІ ВІДКЛЮЧЕННЯ‼️', 'emergency_region'],
  ['📢 Шановні споживачі‼️ Повідомляємо про скасування ГРАФІКА ПОГОДИННИХ ВІДКЛЮЧЕНЬ до окремого розпорядження диспетчерського центру НЕК "Укренерго"‼️', 'gvp_cancelled'],
  ['📢 Шановні споживачі‼️ Повідомляємо про застосування ГРАФІКА ПОГОДИННИХ ВІДКЛЮЧЕНЬ до окремого розпорядження диспетчерського центру НЕК "Укренерго"‼️', 'gvp_applied'],
  ['📢 Шановні споживачі‼️ Повідомляємо, що за розпорядженням диспетчерського центру НЕК "Укренерго", 05 ГРУДНЯ діятимуть наступні черги: 1.2 08:00-12:00', 'queue'],
  ['Шановні мешканці м. ЖОВТІ ВОДИ! Застосовуються ЕКСТРЕНІ АВАРІЙНІ ВІДКЛЮЧЕННЯ!', 'emergency_city'],
  ['📢 Шановні мешканці м. ЖОВТІ ВОДИ‼️ Повідомляємо, що значна частина міста знеструмлена через технологічне порушення, спричинене діями сторонньої організації.', 'blackout_city'],
  ['📢 Шановні мешканці м. ПАВЛОГРАД‼️ Значна частина міста знеструмлена через технологічне порушення.', null],
  ['Шановні мешканці! Частина міста залишилася без електроенергії через пошкодження електромереж.', 'blackout_region'],
  ['Для уникнення припинення електропостачання споживач має звернутися до оператора системи розподілу.', null],
  ["📢 Шановні споживачі! Повідомляємо, що у зв'язку з проведенням ремонтних робіт, 26-27 ГРУДНЯ з 08:00 до 17:00 у м. ЖОВТІ ВОДИ буде припинено подачу електроенергії за адресами: вул. Михайла Грушевського: 30, 32, 34-40 (парні), 40А; вул. Ярослава Мудрого: 10.", null],
  ['Шановні мешканці м. ЖОВТІ ВОДИ! Припинено подачу електроенергії через пошкодження електромереж.', 'blackout_city'],
  ['📢 Шановні споживачі‼️ Повідомляємо, що 10 ГРУДНЯ з 00:00 будинки за адресами: вул. Геологічна: 1-16, тимчасово відключатимуться за графіком черги 1.2.', null],
  ['черга 2.1 і 3.2', null],
];

function selftest() {
  const filters = SELFTEST_CASES.map(([text, expected]) => {
    const got = findMatch(text);
    return { text: text.split('\n')[0].slice(0, 60), expected, got, ok: got === expected };
  });

  const signatures = SELFTEST_SIGNATURE_CASES.map(([a, b, same]) => {
    const equal = signatureOf(a) === signatureOf(b);
    return {
      text: a.split('\n')[0].slice(0, 55),
      expected: same ? 'повтор' : 'разные',
      ok: equal === same,
    };
  });

  const headers = SELFTEST_HEADER_CASES.map(([text, kind, expected]) => {
    const got = buildHeader(text, kind);
    return { text: kind, expected, got, ok: got === expected };
  });

  const edits = SELFTEST_EDIT_CASES.map(([base, expected]) => {
    const got = buildUpdateHeader(base);
    return { text: base.slice(0, 40), expected, got, ok: got === expected };
  });

  const blocks = SELFTEST_BLOCK_CASES.map(([text, expected]) => {
    const got = extractQueueBlock(text, '1.2');
    return {
      text: text.split('\n')[0].slice(0, 45),
      expected: expected ? expected.replace(/\n/g, ' / ') : null,
      got: got ? got.replace(/\n/g, ' / ') : null,
      ok: got === expected,
    };
  });

  const now = Date.now();
  const duplicates = SELFTEST_DUPLICATE_CASES.map(([hours, from, to, expected]) => {
    const recent = [{
      h: 'sig:1',
      channel: from,
      id: 1,
      at: new Date(now - hours * 3600 * 1000).toISOString(),
    }];
    const got = isDuplicateEntry(recent, 'sig:1', to, now);
    return {
      text: `${hours} ч, ${from} → ${to}`,
      expected: expected ? 'повтор' : 'новое',
      got: got ? 'повтор' : 'новое',
      ok: got === expected,
    };
  });

  const schedules = SELFTEST_SCHEDULE_CASES.map(([a, b, expected]) => {
    const keyA = queueScheduleKey(a, 'queue');
    const keyB = queueScheduleKey(b, 'queue');
    const same = keyA !== null && keyA === keyB;
    return {
      text: a.split('\n')[0].slice(0, 45) + ' ↔ ' + b.split('\n')[0].slice(0, 45),
      expected: expected ? 'один график' : 'разные',
      got: same ? 'один график' : 'разные',
      ok: same === expected,
    };
  });

  return { filters, signatures, headers, edits, blocks, duplicates, schedules };
}

// Выжимка блока своей очереди из графика.
const SELFTEST_BLOCK_CASES = [
  [
    '📢 Шановні споживачі! 05 ГРУДНЯ діятимуть наступні черги:\n' +
      '🔹 Черга 1.1\n12:30-20:30\n\n🔹 Черга 1.2\n12:30-20:30\n\n🔹 Черга 2.1\n10:00-20:30',
    '🔴 12:30-20:30',
  ],
  [
    '1.1\n00:00-01:00\n04:30-11:30\n\n1.2\n00:00-01:00\n04:30-11:30\n\n2.1\n00:00-04:00',
    '🔴 00:00-01:00\n🔴 04:30-11:30',
  ],
  [
    'Графік на 05 ГРУДНЯ\nЧерга 1.2: 15:00-23:30\nЧерга 2.1: 10:00-18:00',
    '🔴 15:00-23:30',
  ],
  [
    'Повідомляємо про планові роботи у м. ЖОВТІ ВОДИ',
    null,
  ],
  [
    'Повідомляємо про зміни в ГПВ 07 ГРУДНЯ, за розпорядженням диспетчерського центру НЕК "Укренерго", з 00:00 до 04:00 додатково застосовуються відключення черг 1.2 та 2.2. З 04:00 до 08:00 - черг 4.1 та 4.2',
    '🔴 00:00-04:00',
  ],
];

// Шапка обновления при правке поста.
const SELFTEST_EDIT_CASES = [
  ['⚡️ Графік на 04 ГРУДНЯ 📅', '⚡️ Графік на 04 ГРУДНЯ 📅 (оновлено)'],
  ['⚡️ Ваша адреса — Михайла Грушевського 80', '⚡️ Ваша адреса — Михайла Грушевського 80 (оновлено)'],
];

// Проверка шапок: календарь ставится после даты и только в шапке.
const SELFTEST_HEADER_CASES = [
  ['📢 Шановні споживачі! 17 ЛИСТОПАДА діятимуть наступні черги: 1.2', 'queue',
    '⚡️ Графік на 17 ЛИСТОПАДА 📅'],
  ['Повідомляємо про зміни у ГПВ 18 ЛИСТОПАДА за розпорядженням …', 'queue',
    '⚡️ Зміни в черзі 1.2 на 18 ЛИСТОПАДА 📅'],
  ['Аварія по вул. Михайла Грушевського, 80, сьогодні, 2 грудня, тимчасово', 'address',
    '⚡️ Ваша адреса — Михайла Грушевського 80 на 2 ГРУДНЯ 📅'],
  ['Шановні споживачі! Застосовуються ЕКСТРЕНІ ВІДКЛЮЧЕННЯ!', 'emergency_region',
    '⚡️ Екстрені відключення — вся область'],
  ['📢 Шановні мешканці м. ЖОВТІ ВОДИ‼️ Повідомляємо, що значна частина міста знеструмлена через технологічне порушення.', 'blackout_city',
    '⚡️ Аварійне відключення — Жовті Води'],
];

// Пары текстов: второй — репост первого (или нет).
const SELFTEST_SIGNATURE_CASES = [
  ['Аварія по вул. Паркова, 11. Тимчасово призупинено водопостачання.',
   'Аварія по вул. Паркова, 11. Тимчасово призупинено водопостачання.\nДжерело: КП ЖТМ', true],
  ['АВАРІЯ по вул. Паркова, 11! Тимчасово призупинено водопостачання',
   'Аварія по вул. Паркова, 11. Тимчасово призупинено водопостачання.', true],
  ['Аварія по вул. Паркова, 11.\nПідписуйтесь на канал @zhv_rada',
   'Аварія по вул. Паркова, 11.', true],
  ['Аварія по вул. Паркова, 11, 2 грудня. Тимчасово призупинено водопостачання.',
   'Аварія по вул. Паркова, 11, 3 грудня. Тимчасово призупинено водопостачання.', false],
  ['Аварія по вул. Паркова, 11. Тимчасово призупинено водопостачання.',
   'Аварія по вул. Незалежна, 11. Тимчасово призупинено водопостачання.', false],
];

// Окна дедупликации: внутри одного канала 48 часов, между каналами 7 дней.
// Реальный случай 4621 → 19850: тот же текст пришёл из другого канала
// через 51,5 часа и раньше отправлялся повторно.
const SELFTEST_DUPLICATE_CASES = [
  [1, 'cek_info', 'cek_info', true],
  [50, 'cek_info', 'cek_info', false],
  [50, 'cek_info', 'zhv_rada', true],
  [167, 'cek_info', 'zhv_rada', true],
  [170, 'cek_info', 'zhv_rada', false],
];

// Один и тот же график очереди 1.2 в разных постах (случай 4660 → 4661):
// во втором посте изменились другие очереди, а наши часы остались прежними.
const SELFTEST_SCHEDULE_CASES = [
  [
    '📢 Повідомляємо, що 29 ГРУДНЯ застосовуватимуться відключення:\n' +
      '🔹 Черга 1.1\n08:00-11:30\n\n🔹 Черга 1.2\n08:00-11:30\n18:30-22:00\n\n' +
      '🔹 Черга 2.1\n18:30-22:00',
    '📢 Повідомляємо про зміни у ГПВ на 29 ГРУДНЯ:\n' +
      '🔹 Черга 1.1\n18:30-20:00\n\n🔹 Черга 1.2\n08:00-11:30\n18:30-22:00\n\n' +
      '🔹 Черга 2.1\n08:00-11:30\n18:30-22:00',
    true,
  ],
  [
    '29 ГРУДНЯ\n🔹 Черга 1.2\n08:00-11:30\n18:30-22:00',
    '29 ГРУДНЯ\n🔹 Черга 1.2\n18:30-22:00\n08:00-11:30',
    true,
  ],
  [
    '29 ГРУДНЯ\n🔹 Черга 1.2\n08:00-11:30\n18:30-22:00',
    '29 ГРУДНЯ\n🔹 Черга 1.2\n08:00-11:30\n18:30-23:00',
    false,
  ],
  [
    '29 ГРУДНЯ\n🔹 Черга 1.2\n08:00-11:30\n18:30-22:00',
    '30 ГРУДНЯ\n🔹 Черга 1.2\n08:00-11:30\n18:30-22:00',
    false,
  ],
  [
    '29 ГРУДНЯ\n🔹 Черга 1.2\n08:00-11:30\n18:30-22:00',
    '29 ГРУДНЯ\n🔹 Черга 1.2\n8:00-11:30\n18:30-22:00',
    true,
  ],
  [
    '29 ГРУДНЯ скасовуються відключення\n🔹 Черга 1.2\n08:00-11:30\n18:30-22:00',
    '29 ГРУДНЯ скасовуються відключення\n🔹 Черга 1.2\n08:00-11:30\n18:30-22:00',
    false,
  ],
];
