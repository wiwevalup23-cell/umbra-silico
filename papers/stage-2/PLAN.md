# Этап 2 · запуск и вложения

Один исполнитель, Codex, ведёт обе части [плана передачи](../handoff-2026-12-27/HANDOFF-ARCHIVE.md#5-дальнейший-план) в отдельной ветке `codex/stage2-startup-images` от `cc09c65`. Проверки этапа 1.1 остаются в исходных ветках. Из корня перед коммитами и передачей выполнить `python3 papers/stage-2/check_scope.py`, `git diff --check` и `git diff --cached --check`.

1. На одинаковых данных с 0, 100 и 1 000 заметок замерить запуск до и после. Проверить фактические запросы SQLite, IndexedDB и время загрузки production-сборки в Chromium. Отделить запуск базы после миграций от первого обновления старой версии.
2. Исключить поштучное чтение заметок и вложений на чистом старте. Проверить оба адаптера, состояние до и после публикации блокировки, сбой посередине переноса файлов, корзину, окончательное удаление, повтор и истечение срока хранения. До завершения восстановления не публиковать репозитории.
3. Загружать только адаптер текущей платформы. Сохранить общую БД заметок и изображений, проверить граф начальных импортов, реальную галерею, клавиатуру, RU/EN, узкий экран, офлайн и обновление PWA.
4. Из `apps/app` провести профильные проверки, затем `npm run check`, `npm run lint`, `npm run test:run -- --maxWorkers=2`, `npm run build` и браузерные сценарии. Использовать временные базы и профили, пустые настройки Supabase. Отчёт сохранить в [RESULT.md](RESULT.md). Публикация и слияние отдельно.

## Файлы этапа

```text
apps/app/src/local-store/contracts/local-images-store.ts
apps/app/src/local-store/contracts/index.ts
apps/app/src/local-store/dexie/dexie-images-store.ts
apps/app/src/local-store/sqlite/sqlite-images-store.ts
apps/app/src/local-store/sqlite/sqlite-notes-store.ts
apps/app/src/local-store/local-notes-store-factory.ts
apps/app/src/local-store/dexie/browser-stores.ts
apps/app/src/local-store/sqlite/tauri-stores.ts
apps/app/src/repository/image-repository.ts
apps/app/src/test/image-repository.test.ts
apps/app/src/test/local-images-store.contract.test.ts
apps/app/src/test/stage2-recovery.test.ts
apps/app/src/test/stage2-factory.test.ts
apps/app/scripts/stage2-startup.mjs
apps/app/scripts/stage2-browser.py
apps/app/scripts/stage1-1-pwa.mjs
apps/app/vite.config.ts
papers/stage-2/PLAN.md
papers/stage-2/RESULT.md
papers/stage-2/check_scope.py
```
