# Этап 3 · подписки и список

Основание — [план передачи, раздел 5](../handoff-2026-12-27/HANDOFF-ARCHIVE.md#5-дальнейший-план). Ветка `codex/stage3-subscriptions-list` от `b2ad8d218c58246e2c7fb4a8f1e639972b981094`. Codex ведёт все пункты один, включая координацию. Рабочую копию найти через `git worktree list`. До правок, коммита и передачи проверить происхождение, статус, локальную метку 1.1 и границы из корня командой `python3 papers/stage-3/check_scope.py`. Старые проверки выполнять только в закреплённых копиях. Ход работы и следующий шаг вести в [STATUS.md](../../STATUS.md).

1. На версии этапа 2 сосчитать вызовы NoteList и NoteCard и время до фиксации React на 1 000 карточках. Повторить на тех же данных и сборке после изменений. Отдельно измерить первичный показ, смену выбора, изменение одной записи и обновление родителя. Решение о виртуализации обосновать с учётом фокуса, высоты и переноса.
2. Воспроизвести лишние чтения LiveQuery в StrictMode. Проверить число живых запросов при смене параметров, отменённом рендере, повторном подключении и после размонтирования. Сохранить реакцию на запись, защиту от запоздалых ответов и завершение пустого поиска.
3. Убрать дублирование общего списка в AppWorkspace. Сохранить поиск, активную заметку вне результатов, счётчики, Ctrl+K по всей библиотеке, перемещение из папок и возврат к одному запросу после закрытия окна.
4. Сократить перерисовки. Проверить обновление данных с равным временем, замену обработчиков, RU/EN, узкий экран, клавиатуру, прокрутку, перенос и отмену. Использовать временные профили и локальные синтетические данные.
5. Из `apps/app` выполнить профильные тесты, `npm run check`, `npm run lint`, `npm run test:run -- --maxWorkers=2`, `npm run build` и браузерные проверки. Сохранить результаты, ограничения и откат в `papers/stage-3/RESULT.md`. Из корня проверить `git diff --check`, `git diff --cached --check`, границы и восстановление локального архива. Публикация и слияние отдельно.

## Разрешённые пути

```text
AGENTS.md
HANDOFF.md
STATUS.md
papers/stage-3/PLAN.md
papers/stage-3/RESULT.md
papers/stage-3/check_scope.py
apps/app/scripts/stage3-list.mjs
apps/app/scripts/stage3-list.tsx
apps/app/scripts/stage3-browser.py
apps/app/src/app/App.tsx
apps/app/src/app/WorkspaceDialogs.tsx
apps/app/src/repository/live-query.ts
apps/app/src/repository/note-repository.ts
apps/app/src/viewmodel/live-query-view-model.ts
apps/app/src/viewmodel/active-note-view-model.ts
apps/app/src/viewmodel/lock-modal-view-model.ts
apps/app/src/viewmodel/notes-view-model.ts
apps/app/src/viewmodel/index.ts
apps/app/src/ui/components/notes/NoteList.tsx
apps/app/src/ui/components/notes/NoteCard.tsx
apps/app/src/ui/styles/silicon-nostalgia.css
apps/app/src/test/stage3-subscriptions.test.tsx
apps/app/src/test/stage3-list.test.tsx
```
