# Этап 1.1 · сохранность правок и работа без сети

База приложения — локальное слияние `aa7add4` в `codex/stage1-integration`. Оно включает Codex `d94f3cb` и Gemini Neon `5f4ad60`. Локальная метка `codex/stage1.1-base` указывает на следующий коммит с этим планом и [правилами](../../AGENTS.md). Обе рабочие ветки начинаются с метки. Папки этапа 1 остаются для сравнения.

## Как работать параллельно

- **Codex** · `codex/stage1.1-core` · `$HOME/.codex/worktrees/umbra-stage1.1-core/umbra silico` · порт 5184.
- **Gemini Neon** · `codex/stage1.1-neon` · `$HOME/.codex/worktrees/umbra-stage1.1-neon/umbra silico` · порт 5185. [Промпт и команды](NEON.md).
- **Координатор** · исходная папка на `codex/stage1-integration`. Новое слияние выполняется отдельно после передачи обеих веток.

Из корня своей копии выполни `python3 papers/stage-1.1/check_scope.py core` или `python3 papers/stage-1.1/check_scope.py neon`. Проверка читает списки из помеченного коммита, сверяет ветку и происхождение HEAD, проверяет разницу с базой, индекс, рабочие изменения и новые неигнорируемые файлы. Переименование учитывает оба пути. Проверка ничего не исправляет и не блокирует запись. Файлы в списках разрешены для изменения по необходимости. Новый путь или изменение общей сигнатуры сначала согласуй с координатором.

**Стык между задачами.** Сохраняем `onChangeTitle(noteId, title): Promise<number>` и `onChangeDocument(noteId, document): Promise<number>`. Успех возвращает локальную ревизию после записи. Ошибка оставляет редактору возможность защитить черновик. Подтверждение сервера не является повторным редактированием. Вызов `void syncViewModel.refreshPendingOperations()` остаётся совместимым. Только Neon может менять App.tsx и WorkspaceDialogs.tsx для защиты несохранённой правки. Codex не меняет редактор. Обновления зависимостей, миграции и изменения протокола сервера требуют отдельного решения.

## Codex · данные и синхронизация

1. **C1. Запоздалое подтверждение.** Задержи ответ на отправку версии 2. До ответа запиши версию 3, в отдельных сценариях заблокируй или окончательно удали заметку. Отдели подтверждение своей операции от входящих изменений. Сверяй идентификатор операции и свежую запись в очереди этой заметки. Исключи откат содержимого, разблокировку, потерю активной сессии и повторное создание удалённого. Проверь статус конкретной операции, конфликт на свежих данных, повтор ответа и собственное эхо realtime. Сетевой запрос не должен удерживать очередь записи.
2. **C2. Порядок версий.** Для правок с ID `op_z`, затем `op_a` проверь одинаковое время и откат часов. История после повторного открытия показывает 3, 2, 1, отправка идёт 1, 2, 3. При очистке сохрани текущий `lastOpId`. Проверь оба адаптера, старые коллизии и план запроса SQLite. Опиши пределы восстановления старых записей без миграции.
3. **C3. Очередь отправки.** Проверь 0, 50, 51 и 1 001 операцию. При размере пакета 50 на 1 001 успешную операцию нужен 21 непустой пакет. Учти потерю сети, ошибку, остановку, отсутствие прогресса и устаревший результат подсчёта, включая отказ. Раздели запрос запуска и ожидание окончания синхронизации. Сохрани локальный режим без чтения очереди.

Из `apps/app` начни с `npm run test:run -- --maxWorkers=2 note-repository local-notes-store.contract note-history sync-engine viewmodel automation-gateway stage1-core stage1-1-core stage1-1-sync`.

### Файлы Codex

<!-- scope:core -->
```text
apps/app/src/repository/contracts/note-repository.ts
apps/app/src/repository/contracts/index.ts
apps/app/src/repository/note-repository.ts
apps/app/src/repository/note-write-queue.ts
apps/app/src/repository/note-history.ts
apps/app/src/repository/mappers/remote-note-mapper.ts
apps/app/src/repository/mappers/local-note-mapper.ts
apps/app/src/local-store/contracts/local-notes-store.ts
apps/app/src/local-store/contracts/local-records.ts
apps/app/src/local-store/contracts/index.ts
apps/app/src/local-store/sqlite/sqlite-notes-store.ts
apps/app/src/local-store/dexie/dexie-notes-store.ts
apps/app/src/local-store/serialization.ts
apps/app/src/sync/index.ts
apps/app/src/sync/sync-engine.ts
apps/app/src/sync/remote-push.ts
apps/app/src/sync/remote-pull.ts
apps/app/src/sync/sync-runner.ts
apps/app/src/sync/outbox-processor.ts
apps/app/src/sync/conflict-policy.ts
apps/app/src/sync/realtime-listener.ts
apps/app/src/viewmodel/sync-view-model.ts
apps/app/src/test/note-repository.test.ts
apps/app/src/test/note-history.test.ts
apps/app/src/test/local-notes-store.contract.test.ts
apps/app/src/test/sync-engine.test.ts
apps/app/src/test/automation-gateway.test.ts
apps/app/src/test/viewmodel.test.tsx
apps/app/src/test/stage1-core.test.ts
apps/app/src/test/stage1-1-core.test.ts
apps/app/src/test/stage1-1-sync.test.ts
apps/app/scripts/stage1-core.mjs
papers/stage-1.1/CORE-RESULT.md
```

## Gemini Neon · редактор и PWA

1. **N1. Завершение автосохранения.** Сначала воспроизведи отказ финальной записи при смене заметки и возврате после разблокировки. Закрытый редактор не должен ставить таймеры или перезаписывать новую сессию. Сохрани повтор при открытом редакторе. Защити последнюю правку и сообщи пользователю о неудаче до потери черновика. Проверь отказ уже начатой записи, правку во время неё, Ctrl+S, blur, смену ID, StrictMode, блокировку и окончательное удаление. Для закрытых заметок исключи постоянное хранение открытого текста.
2. **N2. Кэш PWA.** Устрани дубли с разными ревизиями в сгенерированном precache. Сохрани `includeAssets` и все ресурсы. Проверенный вариант для старта — добавить в `workbox.globIgnores` повторно сканируемые пути `assets/fons/*`, `assets/mac-hello-1984.svg` и `assets/player-bg.webp`. На исходной сборке было 113 уникальных URL, включая шесть JPG-фонов. Проверяй реальные пути и ревизии, число меняется со сборкой.
3. **N3. Проверка браузером.** На неизменённом `dist/sw.js` проверь чистую установку, обновление между двумя сборками на одном origin, кэш и перезагрузку без сети. Проверь оба порядка первого открытия чата и редактора, формулы, шрифты, картинки, локали RU/EN, узкий экран и `VITE_BASE_PATH`. Пустой кэш и конфликтующие ревизии должны ломать проверку. Не подменяй ответ service worker и не считай один `ready` доказательством. По возможности вынеси выбор Python в переменную окружения с запасным `python3` и проверь граф начальных импортов.

Из `apps/app` начни с `npm run test:run -- --maxWorkers=2 editor-autosave editor-incoming-document editor-audit-regressions editor-save-payload pwa-readiness stage1-neon stage1-1-neon stage1-1-pwa`.

### Файлы Gemini Neon

<!-- scope:neon -->
```text
apps/app/src/ui/editor/NoteEditor.tsx
apps/app/src/ui/editor/EditorShell.tsx
apps/app/src/ui/editor/NoteTitleField.tsx
apps/app/src/ui/editor/debounced-autosave.ts
apps/app/src/ui/editor/autosave-status.ts
apps/app/src/ui/editor/index.ts
apps/app/src/app/App.tsx
apps/app/src/app/WorkspaceDialogs.tsx
apps/app/src/shared/i18n/en.ts
apps/app/src/shared/i18n/ru.ts
apps/app/src/ui/note-presentation.ts
apps/app/src/pwa/register-service-worker.ts
apps/app/vite.config.ts
apps/app/src/test/editor-autosave.test.ts
apps/app/src/test/editor-incoming-document.test.tsx
apps/app/src/test/editor-audit-regressions.test.tsx
apps/app/src/test/editor-save-payload.test.ts
apps/app/src/test/pwa-readiness.test.ts
apps/app/src/test/stage1-neon.test.ts
apps/app/src/test/stage1-neon.test.tsx
apps/app/src/test/stage1-1-neon.test.tsx
apps/app/src/test/stage1-1-pwa.test.ts
apps/app/scripts/stage1-neon.mjs
apps/app/scripts/stage1-1-pwa.mjs
papers/stage-1.1/NEON-RESULT.md
```

## Передача и общая приёмка

Выполни все проверки из [AGENTS.md](../../AGENTS.md). Оставь в своём отчёте исходное воспроизведение, изменения, команды, результаты, ограничения и откат. Хеш итогового коммита передай в чате. Не добавляй сборки, профили и временные данные в Git.

После передачи Neon читает изменения C1 и проверяет блокировку, Codex проверяет завершение редактора и запуск PWA. Каждый исправляет замечания в своей копии. На общей версии координатор повторяет полные проверки, сценарии обеих веток и переключение заметок во время синхронизации. Переход к этапу 2 — после общей приёмки.
