# Этапы 4–8 · границы и приёмка

Ветка codex/stage4-8-performance от 7c1c4f9. Ведущий отвечает за репозиторий, общие контракты, журнал и проверку. По одному автору у SQLite и Dexie, третий отвечает за формат страниц. Только ведущий запускает тяжёлые проверки и коммитит. Одна выделенная копия с раздельными наборами файлов. При возобновлении читать STATUS.md и Git. Без публикации.

4. Удалять папку одной транзакцией с перемещением детей, записями истории и однократным обновлением подписок. Восстанавливать резервную копию пакетно без перезаписи. Воспроизвести частичный отказ и проверить откат на обеих БД. Сравнить число запросов и время.
5. Измерить запись больших документов, получение списка версий и восстановление. Исключить лишние обходы и чтение полных снимков для списка.
6. Сохранить точность поиска подстроки, кириллицу и секретность закрытых записей. Отделить проекции Dexie, проверить обновление существующих БД.
7. Измерить большие чаты до и после. Постраничное локальное хранение, миграция и возврат, история, блокировка, вложения, обмен полным документом через существующие контракты.
8. Повторить регрессии, замеры, сборку, браузерные сценарии и доступные нативные проверки на изолированных данных. Проверить архив и откат. Записать ограничения.

```text
AGENTS.md
STATUS.md
HANDOFF.md
papers/stage-[45678]/PLAN.md
papers/stage-[45678]/RESULT.md
papers/stage-4/check_scope.py
apps/app/src/local-store/contracts/*.ts
apps/app/src/local-store/index.ts
apps/app/src/local-store/serialization.ts
apps/app/src/local-store/chat-pages.ts
apps/app/src/local-store/dexie/*.ts
apps/app/src/local-store/sqlite/*.ts
apps/app/src/local-store/sqlite/sqlite-schema.sql
apps/app/src/repository/*.ts
apps/app/src/repository/contracts/*.ts
apps/app/src/shared/document-text.ts
apps/app/src/shared/contracts/chat.ts
apps/app/src/shared/i18n/en.ts
apps/app/src/shared/i18n/ru.ts
apps/app/src/chat/chat-log.ts
apps/app/src/chat/index.ts
apps/app/src/app/App.tsx
apps/app/src/viewmodel/chat-view-model.ts
apps/app/src/viewmodel/active-note-view-model.ts
apps/app/src/ui/components/chat/*.tsx
apps/app/src/test/local-notes-store.contract.test.ts
apps/app/scripts/stage2-browser.py
apps/app/src/test/stage[45678]-*.ts
apps/app/src/test/stage[45678]-*.tsx
apps/app/scripts/stage[45678]-*.mjs
apps/app/scripts/stage[45678]-*.py
```
