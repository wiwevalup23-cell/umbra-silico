# Этап 1 · сохранение заметок и загрузка интерфейса

Оба исполнителя могут начинать сразу. Приложение на старте этапа соответствует `255b235` (v0.0.8). Общий коммит дополнительно содержит инструкции и проверку границ. Все пути файлов ниже указаны от корня своей копии.

## Рабочие копии

- **Codex** работает в `$HOME/.codex/worktrees/umbra-stage1-core/umbra silico`, ветка `codex/stage1-core`. Для Vite использует порт 5174.
- **Gemini Neon** работает в `$HOME/.codex/worktrees/umbra-stage1-neon/umbra silico`, ветка `codex/stage1-neon`. Для Vite использует порт 5175. [Стартовый промпт](NEON.md).
- **Координатор** оставляет исходную папку на ветке `codex/stage1-integration` для проверки и последующей сборки результатов. Во время разработки обе рабочие ветки сохраняют общую базу. Не вливать одну в другую.

Прочитай [AGENTS.md](../../AGENTS.md). В корне своей копии запусти `python3 papers/stage-1/check_scope.py core` или `python3 papers/stage-1/check_scope.py neon`. Сохрани выведенный SHA базы. Повтори проверку перед коммитом и передачей. Скрипт только читает Git, проверяет ветку, коммиты, индекс, рабочие изменения и новые неигнорируемые файлы. Это проверка, а не блокировка записи.

Для запуска приложения из `apps/app` используй `npm run dev -- --host 127.0.0.1 --port 5174 --strictPort` для Codex или ту же команду с `5175` для Neon. Для профилирования используй production-сборку. Браузерные профили и тестовые БД должны быть отдельными.

## Codex · сохранение и хранилища

**C1. Защитить параллельное сохранение.** Сначала воспроизвести две правки одной заметки через одновременные `flush()` заголовка и текста. Согласовать весь цикл чтения, изменения и записи по ID. Не ставить разные заметки в одну глобальную очередь. Сохранить правила автозаголовка, повтор после ошибки, историю, блокировку и защиту черновика от запоздавшего обновления.

Проверить обе очередности правок. После повторного открытия остаются оба поля. Два самостоятельных успешных обновления версии 1 дают версии 2 и 3. Сбой первой записи не блокирует следующую. Проверить Ctrl+S, потерю фокуса и смену заметки. Отдельно указать границы гарантии для других вкладок и внешней синхронизации.

**C2. Убрать чтение очереди ради счётчика.** В локальном режиме монтирование и ручное обновление не читают очередь. При наличии сервера `countPendingOps(): Promise<number>` проходит через NoteRepository и LocalNotesStore к SQLite и Dexie. Считать только `pending` без загрузки документов. Сохранить `getPendingOps(limit)` для отправки. Обновить заглушки и прежнее ожидание в `viewmodel.test.tsx`. Проверить 0, 51 и 1 001 операцию и смешанные статусы.

**C3. Индекс истории.** Добавить идемпотентный индекс `note_ops(note_id, created_at DESC)`. На реальной синтетической SQLite сравнить `EXPLAIN QUERY PLAN` обоих запросов истории до и после. Проверить повторную инициализацию старой БД, порядок версий и отсутствие временной сортировки. Настройки надёжности записи оставить прежними.

Профильная проверка из `apps/app` — `npm run test:run -- --maxWorkers=2 note-repository editor-autosave editor-incoming-document viewmodel sync-engine local-notes-store.contract note-history automation-gateway stage1-core`.

### Файлы Codex

<!-- scope:core -->
```text
apps/app/src/repository/contracts/note-repository.ts
apps/app/src/repository/note-repository.ts
apps/app/src/repository/note-write-queue.ts
apps/app/src/local-store/contracts/local-notes-store.ts
apps/app/src/local-store/sqlite/sqlite-notes-store.ts
apps/app/src/local-store/sqlite/sqlite-schema.sql
apps/app/src/local-store/dexie/dexie-notes-store.ts
apps/app/src/sync/sync-engine.ts
apps/app/src/viewmodel/sync-view-model.ts
apps/app/src/viewmodel/active-note-view-model.ts
apps/app/src/ui/editor/NoteEditor.tsx
apps/app/src/ui/editor/debounced-autosave.ts
apps/app/src/test/note-repository.test.ts
apps/app/src/test/note-history.test.ts
apps/app/src/test/editor-autosave.test.ts
apps/app/src/test/editor-incoming-document.test.tsx
apps/app/src/test/viewmodel.test.tsx
apps/app/src/test/sync-engine.test.ts
apps/app/src/test/local-notes-store.contract.test.ts
apps/app/src/test/automation-gateway.test.ts
apps/app/src/test/stage1-core.test.ts
apps/app/src/test/stage1-core.test.tsx
apps/app/scripts/stage1-core.mjs
papers/stage-1/CORE-RESULT.md
```

## Gemini Neon · форматирование дат и начальная загрузка

**N1. Кэш дат.** Переиспользовать `Intl.DateTimeFormat` в `createTranslator` для эквивалентных параметров. Сохранить вывод `ru` и `en`, смену локали, дату и время при отсутствии опций, часовой пояс, разные наборы опций и исходную строку при неверной дате. Сравнить с текущим выводом на одном движке. Избежать неограниченного роста кэша.

**N2. Отделить галерею от редактора.** Убрать TipTap и ProseMirror из статических зависимостей первого экрана. Оставить единые `ImageSourceContext` и `useImageSource` для галереи, чата и редактора. Допустим второй явный публичный вход `@/ui/document/images`. При необходимости в ESLint разрешить только этот файл для нужного слоя, сохранить закрытыми внутренние модули. Не отключать текущие проверки.

**N3. Загрузить CSS KaTeX вместе с ленивыми модулями.** Проверить оба варианта первого открытия — сразу редактор или сразу чат. Формулы и шрифты должны работать при прямом открытии, переключении и повторном запуске PWA офлайн. Сохранить загрузку картинок и освобождение URL.

**N4. Подтвердить результат.** До первого изменения и после последнего собрать один и тот же production-вариант. Сравнить байты и gzip основного JS, всех начальных статических зависимостей и CSS, отдельно отметить отложенные чанки. Сравнить обновление уже открытого списка из 1 000 синтетических карточек, меняя первую строку, на одном движке и одной локали. После трёх прогревов взять медиану минимум семи обновлений. Замер одного форматтера, JSDOM и время открытия всего приложения указывать отдельно. Не обещать ускорение Tauri по результатам Chromium.

Профильная проверка из `apps/app` — `npm run test:run -- --maxWorkers=2 i18n architecture use-image-source p4-gallery-ux editor-rich-text chat-ui ui-shell pwa-readiness stage1-neon`.

### Файлы Gemini Neon

<!-- scope:neon -->
```text
apps/app/src/shared/i18n/index.ts
apps/app/src/main.tsx
apps/app/src/ui/document/index.ts
apps/app/src/ui/document/images.ts
apps/app/src/ui/document/image-source-context.ts
apps/app/src/ui/document/use-image-source.ts
apps/app/src/ui/components/notes/NoteImageGallery.tsx
apps/app/src/ui/editor/index.ts
apps/app/src/ui/components/chat/index.ts
apps/app/eslint.config.js
apps/app/src/test/i18n.test.ts
apps/app/src/test/use-image-source.test.tsx
apps/app/src/test/p4-gallery-ux.test.tsx
apps/app/src/test/editor-rich-text.test.ts
apps/app/src/test/chat-ui.test.tsx
apps/app/src/test/stage1-neon.test.ts
apps/app/src/test/stage1-neon.test.tsx
apps/app/scripts/stage1-neon.mjs
apps/app/scripts/stage1-neon-list.tsx
apps/app/scripts/stage1-neon-list.html
papers/stage-1/NEON-RESULT.md
```

## Передача и интеграция

1. Списки выше задают допустимые пути, включая возможные новые файлы. Меняй только необходимые. Другие файлы доступны для чтения с учётом [правил проекта](../../AGENTS.md). Если требуется другой путь, укажи причину и минимальную правку координатору. В это время продолжай остальные задачи.
2. Общие документы, зависимости и lock-файл, конфигурацию Vite, `App.tsx`, реальную БД и сервер не меняем. Виртуализация, перестройка LiveQuery, миграция чатов, пакетные операции, динамическая загрузка адаптеров и переделка восстановления вложений остаются следующими задачами.
3. Каждый выполняет общие проверки из AGENTS.md, фиксирует свои изменения локально, затем создаёт свой `CORE-RESULT.md` или `NEON-RESULT.md` отдельным коммитом. Включи SHA базы и коммитов кода, сценарий и результаты до/после, команды и исход проверок, пропуски, риски, откат и вопросы для ревью. Хеш последнего коммита передай в ответе. Не ждать завершения второй ветки.
4. Координатор сверяет хеши и состав обеих веток. Для независимого ревью каждый читает `git diff <база>..<SHA коллеги>` без перехода в чужую копию. Автор исправляет замечания в своей ветке. После согласования координатор объединяет проверенные коммиты в `codex/stage1-integration` и заново запускает полный набор проверок и оба ключевых сценария. Изменение `main` и публикация требуют отдельной команды пользователя.
