/**
 * Серия кадров сразу после навигации: стартовая анимация, которую иначе не поймать.
 *
 * browser_goto ждёт загрузку и стабилизирует страницу, и к первому screenshot intro уже
 * отыграло — на одной странице hero показывал финальный кадр до старта JS, и в стенде это не
 * увидели никак: ни eval, ни снимок не успевали. Здесь переход ждёт только commit, а дальше
 * снимает viewport с заданным шагом, ничего не останавливая. Стабилизация идёт отдельным
 * переходом уже после — она про полноту кадра, а не про первые секунды.
 *
 * Каденс. Отзыв с Astro-сайта на Vite dev-сервере: шаг 200 мс не держался вовсе — на прогретом
 * сервере кадры приходили через 0,3 / 2,3 / 3,1 / 3,5 с, на холодном через 8 и 17 с. page.screenshot
 * ждёт кадр отрисовки и шрифты, а главный поток страницы в это время занят разбором модулей, и
 * каждый снимок стоит секунды. В chromium поэтому кадры берутся из CDP screencast
 * (Page.startScreencast): компоновщик сам присылает каждый новый кадр с отметкой времени, а серия
 * собирается выбором кадра, который был на экране в нужный момент. Где screencast недоступен
 * (firefox, webkit, отказ CDP), остаётся цикл снимков — и ответ говорит, если шаг сорван, с
 * фактическими отметками кадров.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { CONFIG } from '../config.js';
import { artifactRef, newRunId, runDir } from '../artifacts.js';
import { t } from '../i18n.js';

export const FRAMES_MAX = 12;
export const FRAMES_MIN_STEP_MS = 50;

/** Допуск каденса: кадр, пришедший позже плана больше чем на столько, срывает шаг. */
const CADENCE_SLACK_MS = 100;

/**
 * Сорван ли шаг: фактические отметки против плановых. Отдельной функцией — её проверяет тест,
 * а не только браузер.
 */
export function cadenceReport(times, step) {
  const planned = times.map((_, i) => (times[0] ?? 0) + i * step);
  const late = times.map((at, i) => at - planned[i]);
  const gaps = times.slice(1).map((at, i) => at - times[i]);
  const worst = Math.max(0, ...late);
  const broken = worst > Math.max(CADENCE_SLACK_MS, step / 2);
  return { broken, worstLateMs: Math.round(worst), gapsMs: gaps.map(Math.round) };
}

/**
 * Кадр, который был на экране в момент at: последний пришедший не позже него. Пока страница не
 * нарисовала ничего, кадра нет.
 */
export function pickFrame(frames, at) {
  let found = null;
  for (const frame of frames) {
    if (frame.at <= at) found = frame;
    else break;
  }
  return found;
}

async function viaScreencast(session, url, { total, step, dir }) {
  const page = session.page;
  const cdp = await page.context().newCDPSession(page);
  const raw = [];
  let started = 0;
  const onFrame = (event) => {
    /*
     * Отметка — время показа кадра по часам браузера (секунды эпохи); если она недоступна или
     * явно с других часов, берётся момент получения. Подтверждение обязательно: без него
     * screencast перестаёт слать кадры.
     */
    const now = Date.now();
    const stamp = event.metadata?.timestamp ? event.metadata.timestamp * 1000 : null;
    const at = stamp && Math.abs(stamp - now) < 5000 ? stamp : now;
    raw.push({ at, data: event.data });
    cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {});
  };
  cdp.on('Page.screencastFrame', onFrame);
  const viewport = page.viewportSize();
  try {
    await cdp.send('Page.enable');
    await cdp.send('Page.startScreencast', {
      format: 'png',
      everyNthFrame: 1,
      ...(viewport ? { maxWidth: viewport.width, maxHeight: viewport.height } : {}),
    });
    session.navByTool = true;
    started = Date.now();
    try {
      await page.goto(url, { waitUntil: 'commit', timeout: CONFIG.defaultTimeout });
    } finally {
      session.navByTool = false;
    }
    const commit = Date.now();
    /* Ждём до последней плановой отметки и чуть дольше: кадр мог быть в пути. */
    const until = commit + (total - 1) * step + 150;
    while (Date.now() < until) await new Promise((resolve) => setTimeout(resolve, Math.min(50, until - Date.now())));
    /*
     * На нагруженной машине кадры доходят с опозданием: отметка у них — время показа, так что
     * поздний кадр встаёт на своё место. Если с начала перехода не пришло ни одного, ждём ещё до
     * трёх секунд: статичную страницу это не задерживает, у неё кадр уже есть.
     */
    const grace = Date.now() + 3000;
    while (Date.now() < grace && !raw.some((frame) => frame.at >= started)) await new Promise((resolve) => setTimeout(resolve, 50));

    /* Ни одного кадра — screencast на этой вкладке не работает (занят другим клиентом): серию снимет цикл снимков. */
    if (!raw.length) throw new Error('screencast не прислал ни одного кадра');
    /* Кадры прошлой страницы до commit к серии не относятся. Если новый ещё не нарисован, на экране остаётся старый — это честно. */
    const shots = raw.filter((frame) => frame.at >= started).sort((a, b) => a.at - b.at);
    const before = raw.filter((frame) => frame.at < started).at(-1) || null;
    const frames = [];
    const written = new Map();
    for (let index = 0; index < total; index += 1) {
      const target = commit + index * step;
      const frame = pickFrame(shots, target) || before;
      const t0 = target - started;
      if (!frame) {
        frames.push({ index: index + 1, t: t0, skipped: true, why: 'страница ещё ничего не нарисовала' });
        continue;
      }
      let ref = written.get(frame);
      if (!ref) {
        const file = path.join(dir, `frame-${String(index + 1).padStart(2, '0')}-${t0}ms.png`);
        await fs.writeFile(file, Buffer.from(frame.data, 'base64'));
        ref = { image: artifactRef(file), index: index + 1 };
        written.set(frame, ref);
      }
      frames.push({
        index: index + 1,
        t: t0,
        paintedAt: Math.round(frame.at - started),
        ...(frame === before ? { previousPage: true } : {}),
        ...(ref.index !== index + 1 ? { sameAs: ref.index } : { image: ref.image }),
      });
    }
    /*
     * Страница нарисовала себя позже последнего планового момента (холодный dev-сервер): в серии
     * пусто, но первый настоящий кадр отдаётся отдельно — без него ответ не показал бы ничего.
     */
    let firstPaint = null;
    if (shots.length && !frames.some((frame) => frame.image && !frame.previousPage)) {
      const first = shots.find((frame) => !written.has(frame)) || shots[0];
      const at = Math.round(first.at - started);
      const file = path.join(dir, `first-paint-${at}ms.png`);
      await fs.writeFile(file, Buffer.from(first.data, 'base64'));
      firstPaint = { t: at, image: artifactRef(file) };
    }
    return { frames, paints: shots.length, commitMs: commit - started, firstPaint };
  } finally {
    cdp.off('Page.screencastFrame', onFrame);
    await cdp.send('Page.stopScreencast').catch(() => {});
    await cdp.detach().catch(() => {});
  }
}

async function viaScreenshots(session, url, { total, step, dir }) {
  session.navByTool = true;
  const started = Date.now();
  try {
    await session.page.goto(url, { waitUntil: 'commit', timeout: CONFIG.defaultTimeout });
  } finally {
    session.navByTool = false;
  }
  const commit = Date.now();
  const frames = [];
  for (let index = 0; index < total; index += 1) {
    /* Следующий кадр — по плану от commit, а не «шаг после прошлого»: иначе опоздание копится. */
    const wait = commit + index * step - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const asked = Date.now() - started;
    /* Снимок бывает невозможен в первые миллисекунды (документ ещё пуст) — это не ошибка серии. */
    const shot = await session.page.screenshot({ type: 'png', timeout: 5000 }).catch(() => null);
    /* t — когда кадр снят: снимок ждёт отрисовки, и на занятой странице это секунды после запроса. */
    const at = Date.now() - started;
    const late = at - asked > step ? { askedAt: asked } : {};
    if (shot) {
      const file = path.join(dir, `frame-${String(index + 1).padStart(2, '0')}-${at}ms.png`);
      await fs.writeFile(file, shot);
      frames.push({ index: index + 1, t: at, ...late, image: artifactRef(file) });
    } else {
      frames.push({ index: index + 1, t: at, ...late, skipped: true });
    }
  }
  return { frames, commitMs: commit - started };
}

/* screencast: false — цикл снимков и в chromium: так путь firefox и webkit проверяется там, где установлен один chromium (CI). */
export async function captureFrames(session, url, { count = 6, stepMs = 200, screencast = true } = {}) {
  const total = Math.max(1, Math.min(FRAMES_MAX, Math.round(count)));
  const step = Math.max(FRAMES_MIN_STEP_MS, Math.round(stepMs));
  const dir = await runDir(newRunId('frames'));

  let series = null;
  let method = 'screenshot';
  let fallback = null;
  if (screencast && (session.profile?.browser === 'chromium' || !session.profile?.browser)) {
    try {
      series = await viaScreencast(session, url, { total, step, dir });
      method = 'screencast';
    } catch (err) {
      fallback = err.message.split('\n')[0];
    }
  }
  if (!series) series = await viaScreenshots(session, url, { total, step, dir });

  /*
   * Каденс — по фактическим отметкам. У screencast отметка — когда кадр нарисован: если
   * страница не перерисовывалась, на нескольких плановых моментах один и тот же кадр (sameAs),
   * и это не срыв, а правда об экране. Срыв там — когда страница не рисовала ничего дольше шага
   * подряд в первые секунды: главный поток занят.
   */
  const times = series.frames.filter((frame) => !frame.skipped).map((frame) => frame.t);
  /*
   * Срыв — и опоздание снятых кадров, и кадр, который не снялся вовсе (снимок не дождался
   * отрисовки за 5 с). Первый пропуск — не в счёт: в первые миллисекунды документ ещё пуст.
   */
  const missed = series.frames.filter((frame) => frame.skipped && frame.index > 1);
  const cadence = cadenceReport(series.frames.map((frame) => frame.t), step);
  if (missed.length) cadence.broken = true;
  const result = {
    count: series.frames.length,
    stepMs: step,
    method,
    commitMs: series.commitMs,
    ...(series.paints !== undefined ? { paints: series.paints } : {}),
    frames: series.frames,
    ...(series.firstPaint ? { firstPaint: series.firstPaint } : {}),
    ...(fallback ? { screencastFallback: fallback } : {}),
  };
  if (method === 'screenshot' && cadence.broken) {
    result.cadenceBroken = true;
    result.timestamps = times;
    if (missed.length) result.missedFrames = missed.length;
    result.warning = t({
      ru: `Каденс сорван: план — кадр каждые ${step} мс, фактически кадры на ${times.map((ms) => `${(ms / 1000).toFixed(1)} с`).join(' / ') || 'ни одной отметке'} (опоздание до ${cadence.worstLateMs} мс${missed.length ? `, не снято ${missed.length}` : ''}). Снимок ждёт отрисовки, а главный поток страницы был занят — обычно это dev-сервер, собирающий модули на лету. Промежуточные состояния между этими отметками не сняты.${fallback ? ` Screencast недоступен: ${fallback}.` : ' Ровный шаг даёт screencast — он есть только в chromium.'}`,
      en: `Cadence broken: the plan was a frame every ${step} ms, actual frames at ${times.map((ms) => `${(ms / 1000).toFixed(1)}s`).join(' / ') || 'no mark at all'} (up to ${cadence.worstLateMs} ms late${missed.length ? `, ${missed.length} not captured` : ''}). A screenshot waits for a paint, and the page main thread was busy — usually a dev server compiling modules on the fly. The states between these marks were not captured.${fallback ? ` Screencast unavailable: ${fallback}.` : ' An even step comes from screencast, which only chromium has.'}`,
    });
  }
  /*
   * У screencast плановый момент держится по построению: кадр в серии — тот, что был на экране.
   * Повтор кадра (sameAs) значит, что экран не менялся, и это не срыв: статичная страница так и
   * выглядит. Срыв здесь один — к плановому моменту новая страница не нарисовала ещё ничего.
   */
  const blank = series.frames.filter((frame) => frame.skipped || frame.previousPage);
  if (method === 'screencast' && blank.length) {
    result.cadenceBroken = true;
    result.timestamps = series.frames.map((frame) => frame.t);
    result.paintedAt = series.frames.filter((frame) => frame.paintedAt !== undefined && !frame.previousPage).map((frame) => frame.paintedAt);
    result.warning = t({
      ru: `Каденс сорван со стороны страницы: в ${blank.length} плановых моментах из ${series.frames.length} (${blank.map((frame) => `${(frame.t / 1000).toFixed(1)} с`).join(' / ')}) новая страница ещё ничего не нарисовала — на экране была прежняя или пустота. Это не пропуск стенда: главный поток страницы был занят, обычно dev-сервер собирает модули. Нарисованные кадры — на ${result.paintedAt.map((ms) => `${(ms / 1000).toFixed(1)} с`).join(' / ') || 'ни одного'}.`,
      en: `Cadence broken on the page side: at ${blank.length} of ${series.frames.length} planned moments (${blank.map((frame) => `${(frame.t / 1000).toFixed(1)}s`).join(' / ')}) the new page had not painted anything yet — the screen showed the previous page or nothing. This is not the stand skipping: the page main thread was busy, usually a dev server compiling modules. Painted frames are at ${result.paintedAt.map((ms) => `${(ms / 1000).toFixed(1)}s`).join(' / ') || 'none'}.`,
    });
  }
  result.note = t({
    ru: `Кадры сняты с момента commit, без стабилизации и без ожидания load: t — миллисекунды от начала перехода по плану шага${method === 'screencast' ? ', paintedAt — когда показанный кадр был нарисован (screencast chromium); sameAs — тот же кадр, что под номером, экран не менялся' : ''}. Финальное состояние и обычный ответ навигации — ниже, после отдельного стабилизирующего перехода с animations: "allow".`,
    en: `Frames are captured from commit, without stabilization and without waiting for load: t is milliseconds from the start of the navigation by the planned step${method === 'screencast' ? ', paintedAt is when the shown frame was painted (chromium screencast); sameAs is the same frame as that number, the screen did not change' : ''}. The final state and the usual navigation answer follow below, after a separate stabilizing navigation with animations: "allow".`,
  });
  return result;
}
