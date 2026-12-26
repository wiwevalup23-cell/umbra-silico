# Отчёт Gemini Neon · Umbra Silico, этап 1 (N1–N4)

- **Ветка:** `codex/stage1-neon`
- **Рабочая копия:** `/home/sega/.codex/worktrees/umbra-stage1-neon/umbra silico`
- **Базовый SHA:** `df34b6e951ee478bf956fa24e0b61217637249b4`
- **Коммиты кода:**
  - `bbdb35a` — `perf(i18n): cache Intl.DateTimeFormat with bounded LRU in createTranslator` (N1)
  - `3a67f0e` — `perf(ui): decouple NoteImageGallery from TipTap via @/ui/document/images` (N2)
  - `e709fbc` — `perf(ui): defer KaTeX CSS into lazy editor and chat entry points` (N3)
  - `9d75c9d` — `test(perf): add stage-1 neon verification tests and benchmark harness` (N4 + регрессионные тесты)

---

## 1. Выполненные изменения

### N1 · Ограниченный LRU-кэш `Intl.DateTimeFormat`
- **Файлы:** `apps/app/src/shared/i18n/index.ts`, `apps/app/src/test/i18n.test.ts`
- В `createTranslator` форматтер дат кешируется в ограниченном LRU-кэше (`maxDateFormatterCacheSize = 64`) по каноническому ключу `(locale, sorted defined options)`.
- Эквивалентные опции с разным порядком ключей и явными `undefined`-полями попадают в один и тот же экземпляр `Intl.DateTimeFormat`.
- При отсутствии опций (`undefined`, `{}`) или при передаче только `timeZone`/`hour12` без компонентных полей и без `dateStyle`/`timeStyle` применяются ECMA-402 значения по умолчанию (`year/month/day/hour/minute/second: 'numeric'`), полностью сохраняя вывод `Date.prototype.toLocaleString` (и дату, и время). Невалидная строка даты возвращается без изменений.
- В `i18n.test.ts` добавлена проверка побайтового совпадения с `Date.prototype.toLocaleString` в обеих локалях (`ru`, `en`), для `undefined`/`{}`/`timeZone`/разных наборов опций, переключения локалей, переиспользования экземпляра и вытеснения при превышении лимита 64 записей.

### N2 · Разделение галереи и ядра документа от TipTap/ProseMirror
- **Файлы:** `apps/app/src/ui/document/images.ts` (новый), `apps/app/src/ui/document/index.ts`, `apps/app/src/ui/components/notes/NoteImageGallery.tsx`, `apps/app/eslint.config.js`
- Добавлена вторая явная публичная точка входа `@/ui/document/images`, реэкспортирующая `ImageSourceContext`, `useImageSource` и `type ImageSourceState` без импорта `rich-text.ts` / `@tiptap/*`.
- Полный barrel `src/ui/document/index.ts` реэкспортирует те же сущности из `./images`, поэтому галерея, редактор и чат используют один и тот же объект `ImageSourceContext`.
- `NoteImageGallery.tsx` переведён на импорт из `@/ui/document/images`.
- В `eslint.config.js` добавлено точечное правило `from: { type: ['ui'] } -> to: { type: ['document'], internalPath: 'images.ts' }`. Внутренние файлы (`rich-text.ts`, `image-source-context.ts`, `use-image-source.ts`) остаются закрытыми — это подтверждено негативным тестом через ESLint API в `stage1-neon.test.ts`.
- Статический граф `dist/assets/index-*.js` больше не содержит ни одного модуля TipTap/ProseMirror (`ProseMirror = 0`, `TextStyleKit = 0`, `getStyleProperty = 0`, `Highlight = 0`; в главном бандле остаются только строковые литералы схемы `editor: "tiptap"` из `shared/contracts`).

### N3 · Отложенная загрузка CSS KaTeX вместе с ленивыми модулями
- **Файлы:** `apps/app/src/main.tsx`, `apps/app/src/ui/editor/index.ts`, `apps/app/src/ui/components/chat/index.ts`
- `import 'katex/dist/katex.min.css'` удалён из `src/main.tsx` и добавлен в обе ленивые точки входа: `src/ui/editor/index.ts` и `src/ui/components/chat/index.ts`.
- Vite вынес стили KaTeX в отдельный ленивый чанк `assets/document-D-WqhgTN.css` (28 390 Б / 7 786 Б gzip), который подгружается при первом открытии **любой** из поверхностей (и при прямом открытии редактора, и при прямом открытии чата, и при переключении между ними).
- Шрифты KaTeX и `document-D-WqhgTN.css` автоматически попали в precache-манифест Workbox (`dist/sw.js`, 140 записей против 139 до правок).

### N4 · Воспроизводимый стенд и регрессионные тесты
- **Файлы:** `apps/app/scripts/stage1-neon.mjs`, `apps/app/scripts/stage1-neon-list.tsx`, `apps/app/scripts/stage1-neon-list.html`, `apps/app/src/test/stage1-neon.test.ts`, `apps/app/src/test/stage1-neon.test.tsx`

---

## 2. Методика и результаты замеров (до / после)

### Среда и методика
- **Сборка:** production (`npm run build` / `tsc -b && vite build`, Vite `8.1.3`), одинаковая для «до» (`df34b6e`) и «после».
- **Движки:** Node `v24.13.1` (`linux x64`), Playwright Chromium `131.0.6778.33` (headless, изолированные контексты/временные профили, локальный сервер `127.0.0.1:5175`, синтетические данные и пустая IndexedDB).
- **Условия прогона:** парный последовательный замер «до → сразу после» на одной машине при сопоставимой нагрузке (`loadAvg` 1m: `2.32` до vs `1.88` после).
- **Ограничения стенда:** замеры выполнены в Chromium/Node на синтетических данных; производительность нативного Tauri/WebKitGTK и дискового SQLite IPC не измерялась и по результатам Chromium не экстраполируется.

### 2.1. Production-бандл (байты и gzip, детерминированные цифры)

| Артефакт | До (`df34b6e`) raw / gzip | После (`codex/stage1-neon`) raw / gzip | Изменение |
|---|---:|---:|---:|
| Основной entry JS (`index-*.js`) | 845 026 Б / 247 714 Б | **556 565 Б / 160 406 Б** | **−288 461 Б (−34.1%) / −87 308 Б (−35.2% gz)** |
| Все начальные статические JS (`index` + `UiIcon`) | 917 340 Б / 269 722 Б | **629 642 Б / 182 821 Б** | **−287 698 Б (−31.4%) / −86 901 Б (−32.2% gz)** |
| Начальный CSS (`index-*.css`) | 231 480 Б / 45 941 Б | **203 091 Б / 37 976 Б** | **−28 389 Б (−12.3%) / −7 965 Б (−17.3% gz)** |
| **Всего начальных статических JS + CSS** | **1 148 820 Б / 315 663 Б** | **832 733 Б / 220 797 Б** | **−316 087 Б (−27.5%) / −94 866 Б (−30.1% gz)** |
| Отложенные JS-чанки (всего, 12 файлов) | 801 089 Б / 230 339 Б | 1 088 762 Б / 316 571 Б | +287 673 Б (TipTap/ProseMirror переехали в ленивый `document-*.js`, 706 905 Б) |
| Отложенные CSS-чанки (`document-*.css`, KaTeX) | 0 Б / 0 Б | **28 390 Б / 7 786 Б** | +28 390 Б (перенесено из начального CSS) |

Отложенные чанки после правок: `document-xFyAKDER.js` (706 905 Б / 212 346 Б gz), `supabase-FD6neWud.js` (205 625 Б / 52 226 Б gz), `editor-Ddg4f6c0.js` (111 465 Б / 30 604 Б gz), `document-D-WqhgTN.css` (28 390 Б / 7 786 Б gz), `chat-DN_oR3r2.js` (27 309 Б / 7 430 Б gz), `chat-import` (9 476 Б), `SettingsModal` (7 898 Б), `workbox-window` (5 653 Б), `backup` (4 386 Б), `QuickSwitcher` (4 187 Б), `NoteHistoryDialog` (2 476 Б), `MoveToFolderDialog` (1 727 Б), `TemplatePicker` (1 655 Б).

### 2.2. Обновление открытого списка из 1 000 карточек `NoteList` в Chromium 131
Сценарий: production-сборка стенда `scripts/stage1-neon-list.html` с 1 000 синтетических карточек (смесь сегодняшних, вчерашних, дат текущего и прошлого года); изменяется только первая строка; **3 прогрева + медиана 9 обновлений**.

| Локаль | Метрика | До (медиана, min–max) | После (медиана, min–max) | Изменение |
|---|---|---:|---:|---:|
| `ru` | React commit (`useLayoutEffect`) | **110.5 мс** (104.2–118.8) | **38.1 мс** (36.1–40.9) | **−65.5% (2.9× быстрее)** |
| `ru` | Полный кадр до отрисовки (`rAF → macrotask`) | **136.8 мс** (125.0–159.0) | **51.5 мс** (49.7–71.6) | **−62.4% (2.7× быстрее)** |
| `en` | React commit (`useLayoutEffect`) | **101.2 мс** (98.2–143.8) | **38.0 мс** (35.6–57.8) | **−62.5% (2.7× быстрее)** |
| `en` | Полный кадр до отрисовки (`rAF → macrotask`) | **131.0 мс** (118.0–156.0) | **54.3 мс** (47.4–74.2) | **−58.5% (2.4× быстрее)** |

### 2.3. Отдельные замеры (указаны раздельно по N4)

1. **Изолированный форматтер (`createTranslator.formatDateTime`, 1 000 вызовов, Node `v24.13.1`, 3 прогрева + медиана 9 прогонов):**
   - `ru`: **66.27 мс** (65.86–67.29) → **3.31 мс** (2.86–4.27), **20.0× быстрее** (контрольная сумма длин строк идентична: `6713`).
   - `en`: **63.58 мс** (61.48–65.30) → **2.86 мс** (2.76–8.50), **22.2× быстрее** (контрольная сумма идентична: `6332`).
2. **JSDOM (`NoteList`, 1 000 карточек, смена первой строки, `ru`, 3 прогрева + медиана 9 прогонов):**
   - **337.63 мс** (293.05–459.74) → **240.41 мс** (212.45–396.12), **−28.8%** (основная часть оставшегося времени в JSDOM — искусственный DOM-дифф JSDOM без виртуализации).
3. **Холодное открытие всего приложения в Chromium 131 (`http://127.0.0.1:5175/`, чистый контекст и пустая IndexedDB, `ru`, 3 прогрева + медиана 7 открытий):**
   - `domContentLoaded`: **128.6 мс** (123.4–141.7) → **103.4 мс** (98.2–104.9), **−19.6%**.
   - `load`: **128.6 мс** (123.5–141.7) → **103.4 мс** (98.2–104.9), **−19.6%**.
   - Время до видимого `.sn-note-list-shell`: **272.74 мс** (262.55–318.41) → **239.62 мс** (237.79–334.88), **−12.1%**.
   - Начальный сетевой трансфер (`assets/*.js` + `assets/*.css`): **1 154 473 Б** → **838 386 Б** (**−316 087 Б / −27.4%**).

### 2.4. Проверка N3 (формулы, шрифты, переключение, узкий экран, PWA офлайн)
- **Сначала редактор → затем чат (Chromium 131):** до открытия заметки загружен только `index-*.css` (`katexRulesBeforeOpen: 1` — только правило `.sn-math-editor .katex-error`); при открытии редактора подгружается `document-D-WqhgTN.css` (`229` правил `.katex`), формула `$$E=mc^2$$` рендерится с `.katex-mathml { position: absolute }` и загруженными шрифтами `KaTeX_Main`, `KaTeX_Math`; после переключения в чат формула `$$a^2+b^2=c^2$$` рендерится корректно.
- **Сначала чат → затем редактор (Chromium 131):** до открытия чата `katexRulesBeforeOpen: 1`; при прямом открытии чата подгружается `document-D-WqhgTN.css` (`229` правил `.katex`), формула в пузыре рендерится с `position: absolute` и шрифтами `KaTeX_Main`, `KaTeX_Math`; после переключения в редактор формула также работает.
- **Узкий экран (`390×844`) + клавиатура (`Ctrl+K` → `Escape`) + обе локали (`ru`, `en`):** проверено в Chromium — мобильная навигация `.sn-tab-bar`, `QuickSwitcher` с клавиатуры, формула в редакторе (`mathmlPosition: "absolute"`) и вкладка галереи фото в инспекторе работают в обеих локалях без ошибок.
- **Загрузка и освобождение URL картинок:** проверено в `stage1-neon.test.tsx`, `use-image-source.test.tsx` и `p4-gallery-ux.test.tsx` — общий `ImageSourceContext` (`===`) и освобождение `URL.revokeObjectURL` при размонтировании сохранены.

---

## 3. Проблема вне области `neon` (исходный дефект на базе `df34b6e`)

При живой проверке офлайн-перезапуска PWA в Chromium обнаружен **исходный дефект в `apps/app/vite.config.ts`** (вне `scope:neon`, воспроизводится идентично на `df34b6e` до любых наших правок):

- **Симптом:** `dist/sw.js` падает во время регистрации Workbox с ошибкой `add-to-cache-list-conflicting-entries` и оставляет Cache Storage полностью пустым (`caches.keys() === []`), из-за чего офлайн-перезагрузка страницы падает с `net::ERR_INTERNET_DISCONNECTED`.
- **Причина:** `VitePWA.includeAssets` дублирует файлы, которые уже попадают под `workbox.globPatterns` (`**/*.{css,html,ico,js,png,svg,webmanifest,webp,woff,woff2}`). Для 9 файлов в `public/assets/` (`assets/mac-hello-1984.svg`, `assets/player-bg.webp`, 7 файлов в `assets/fons/*`) `globPatterns` записывает `revision: null`, а `includeAssets` — MD5-ревизию, создавая 9 конфликтующих дублей в `precacheAndRoute(...)`.
- **Минимальная правка для координатора (файл `apps/app/vite.config.ts`):** удалить из `includeAssets` записи, уже покрытые `workbox.globPatterns` (или очистить `includeAssets`, поскольку все перечисленные расширения уже есть в `globPatterns`).
- **Независимая проверка N3 в офлайне:** при подаче того же `dist/sw.js` с дедупликацией конфликтующих записей в памяти тестового сервера (`stage1-neon.mjs` → `deduplicatedSwOffline`) Workbox кеширует **113 записей** (включая отложенный `document-D-WqhgTN.css`, `document-xFyAKDER.js`, `editor-*.js`, `chat-*.js` и шрифты KaTeX), а при `set_offline(True)` офлайн-перезагрузка открывает заметку с формулой и позволяет открыть новый чат с формулой (`mathmlPosition: "absolute"`, шрифты `KaTeX_Main`, `KaTeX_Math`, `online: false`).

---

## 4. Выполненные проверки и их результаты

| Проверка | Команда | Результат |
|---|---|---|
| Границы этапа | `python3 papers/stage-1/check_scope.py neon` | PASS (14 файлов до отчёта, 15 с отчётом; все в `scope:neon`) |
| Whitespace/diff | `git diff --check df34b6e951ee478bf956fa24e0b61217637249b4 HEAD` | PASS (0 замечаний) |
| TypeScript | `npm run check` (`tsc -b`) | PASS (0 ошибок) |
| Линтеры и границы | `npm run lint` (`oxlint && eslint .`) | PASS (0 ошибок, 0 предупреждений, 301 файл) |
| Профильные тесты | `npm run test:run -- --maxWorkers=2 i18n architecture use-image-source p4-gallery-ux editor-rich-text chat-ui ui-shell pwa-readiness stage1-neon` | PASS (10/10 файлов, 73/73 тестов) |
| Полный набор тестов | `npm run test:run -- --maxWorkers=2` | PASS (66/66 файлов, 528/528 тестов) |
| Production-сборка | `npm run build` | PASS (666 мс, `dist/sw.js` сгенерирован) |
| Скрипт N4 + Chromium | `node scripts/stage1-neon.mjs --port 5175 --verify-n3` | PASS (парные замеры до/после + N3) |
| Мобильный UI/клавиатура | Chromium `390×844`, `ru` и `en`, `Ctrl+K`/`Esc`, формула и галерея | PASS |

**Пропущенные проверки и причины:**
- Нативный запуск Tauri/WebKitGTK не выполнялся (вне области N1–N4; результаты Chromium на Tauri не переносятся).
- Реальные заметки, бэкапы, профиль Tauri и боевой Supabase не использовались согласно `AGENTS.md`.
- Офлайн-перезагрузка на немодифицированном `dist/sw.js` падает из-за исходного дефекта `vite.config.ts` (раздел 3 выше); воспроизведено и отделено от наших изменений.

---

## 5. Оставшиеся риски, откат и вопросы для ревью

### Риски
- **Оставшийся вес `NoteList` (~38 мс commit / ~51 мс frame на 1 000 карточек):** N1 убрал 65% времени рендера, но при 1 000 карточек список всё ещё рендерит все 1 000 узлов без мемоизации и виртуализации (запланировано на последующие этапы).
- **Смена системного часового пояса ОС во время открытой сессии:** при отсутствии явного `timeZone` кэш `Intl.DateTimeFormat` сохранит часовой пояс момента создания экземпляра (стандартное поведение `Intl.DateTimeFormat`, при перезагрузке страницы обновляется).
- **Скрипт `scripts/stage1-neon.mjs` для браузерной части** использует локальный Python Playwright (`/home/sega/miniconda3/bin/python`), так как `playwright` не входит в `package.json` (зависимости по плану этапа не менялись).
- **PWA офлайн в реальном `dist/sw.js`** останется сломанным до правки `vite.config.ts` координатором.

### Способ отката
- Откат всей работы этапа до общей базы:
  ```bash
  git reset --hard df34b6e951ee478bf956fa24e0b61217637249b4
  ```
- Выборочный откат отдельной задачи без потери остальных — `git revert <SHA>` (`bbdb35a` для N1, `3a67f0e` для N2, `e709fbc` для N3, `9d75c9d` для N4).

### Вопросы для ревью Codex
1. Достаточен ли лимит LRU-кэша `maxDateFormatterCacheSize = 64` в `src/shared/i18n/index.ts` с учётом всех сценариев (карточки, инспектор, история, обе локали), или стоит пересмотреть ключ/политику при смене часового пояса?
2. Устраивает ли правило `eslint.config.js` (`from: { type: ['ui'] } -> to: { type: ['document'], internalPath: 'images.ts' }`) с точки зрения строгости границ, или стоит дополнительно сузить/расширить его для других слоёв?
3. Согласуем ли с координатором правку `apps/app/vite.config.ts` (убрать дублирующие `includeAssets`), чтобы закрыть обнаруженный дефект `add-to-cache-list-conflicting-entries` в `dist/sw.js`?
