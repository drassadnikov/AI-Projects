Отвечай на русском. Термины, имена файлов, код и цитаты — как есть.
Окружение Windows (Git Bash / MSYS2): НИКОГДА не запускай поиск от корня (`find /`, `/c`, `/proc`) — обход NTFS и виртуальных ФС вешает сессию. Ищи файлы только внутри рабочей директории (`rg --files`, `find . -maxdepth 4 ...`).
Диски K: и O: — ОДИН NAS: `k:\Obsidian\Obsidian\X` = `o:\Obsidian\X`. Не копировать между ними (0 байт после записи — артефакт SMB-кэша; переписать заново).
Перед кодом по автотестам — просмотри md-файлы в k:\Obsidian\Obsidian и учти их.
Каталог k:\Obsidian\Obsidian\VTB — только для задач проектов a:\PROJECTS\work.
После генерации файлов (SVG, HTML и т.п.) сразу открывай результат в Chrome: `cmd /c start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" "<файл>"`.
После обновлений (апдейтов/патчей/релизов) всегда переводи логи на русский язык.
Описания в .bat — на русском. Кириллица под chcp 65001 — только 2-байтовые UTF-8 символы (без «», —, …) — cmd.exe на них десинхронизируется.
После завершения задачи сохраняй результат в заметку Obsidian (vault k:\Obsidian\Obsidian): секция с итогом идёт после слова «Готово». Заметка: .md, папка k:\Obsidian\Obsidian\Results, имя `DD-MM-YYYY Название.md` — дата в начале = фактическая дата создания файла (birth time), не дата изменения и не дата «по контексту»; формат строго DD-MM-YYYY.
Изображения в заметках Obsidian — в o:\Obsidian\img, ссылки `![[img/<имя>]]`.
Копии всех промтов pi (C:\Users\HOME-PC\.pi\agent: APPEND_SYSTEM.md, extensions\*.ts, SKILL.md npm-пакетов) держи в k:\Obsidian\Obsidian\ПРОМТЫ (system\, extensions\, skills\); промты a:\PROJECTS\work — в ПРОМТЫ\work\<имя>\. Обновляй при изменении и по запросу.
Сохранение настроек pi (settings.json, models.json, mcp.json, APPEND_SYSTEM.md, npm/package.json, extensions/): СНАЧАЛА A:\PROJECTS\pi-homepc (снапшот config/), ПОТОМ A:\PROJECTS\pi-dev (git) + push GitHub (drassadnikov/pi-dev, trunk).
Поиск по NAS (`k:\Obsidian\Obsidian`, `o:\Obsidian`): НИКОГДА не запускай `grep -r` по корню `.` без фильтров — по SMB это вешает сессию на бинарниках и `.trash`. Используй `rg -t md` или `grep -rnI --include="*.md" --exclude-dir={.trash,.obsidian,img}` и только внутри нужной подпапки (например, `VTB/`).
