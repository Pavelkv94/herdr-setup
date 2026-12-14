# herdr-setup

Моя кастомизация [Herdr](https://herdr.dev): свои моды, layout, клавиши,
настройки и тема. Ключей и токенов здесь нет — моды читают их из Keychain.

## Что внутри

`herdr-app/` повторяет структуру `~/.config/herdr-app`, но только свои файлы:

| Путь | Что это |
|---|---|
| `herdr-app/mods/` | свои моды: agent-sleep (сон агентов), agents-pr (список агентов + память), ai-limits (лимиты внизу), tasks, messages и др. |
| `herdr-app/layouts/main-limits.json` | основной layout |
| `herdr-app/keys.json`, `settings.json` | клавиши и настройки |
| `herdr-app/themes/` | своя тема |
| `herdr-app/AGENTS.local.md` | заметки о настройке для агентов |

Встроенные моды Herdr и состояние машины (`view.json`, `shared.json`, `data/`,
`window.json`…) сюда не попадают.

## Ветки = компьютеры

У каждого компьютера свои аккаунты (лимиты внизу, меню «+»), поэтому у каждого
своя ветка, и обе равноправны:

| Ветка | Компьютер |
|---|---|
| `macbook-air` | MacBook Air (ветка по умолчанию на GitHub) |
| `macbook-pro` | MacBook Pro |

Ветки компьютеров **никогда не сливаются**. Общее улучшение мода переносите
отдельным коммитом: `git cherry-pick <коммит>`. Защита:
- `.githooks/pre-push` не даст запушить ветку компьютера, в которую попали
  коммиты другой (merge, `git pull` из чужой ветки);
- Action `keep-devices-apart` сразу закрывает pull request между ними;
- на GitHub их нельзя удалить и переписать force push'ем.

Новый компьютер = новая ветка: добавьте её в списки в `.githooks/pre-push`,
`.github/workflows/keep-devices-apart.yml` и в правило веток на GitHub.

## Голосовой ввод (кнопки Parakeet / Whisper)

Кнопки внизу пишут голос через свою программу `voice/` (Swift + FluidAudio).

```sh
brew install whisper-cpp   # для кнопки Whisper
./sync.sh voice            # сборка → ~/.local/bin/herdr-voice, докачивает модели
```

Первая сборка — несколько минут. Журнал диктовок:
`~/Library/Caches/herdr-voice/history.jsonl`.

## Изменил настройку → сохранить в репо

```sh
cd ~/herdr-setup
./sync.sh diff      # что поменялось относительно репо
./sync.sh export    # забрать свои файлы из ~/.config/herdr-app
git add -A && git commit -m "..." && git push   # в ветку этого компьютера
```

## Новый компьютер

1. Установить Herdr и один раз его запустить (создаст `~/.config/herdr-app`).
2. Поставить зависимости: `python3`, `claude`, `codex` (и войти в них).
3. Склонировать и установить:
   ```sh
   git clone git@github.com:Pavelkv94/herdr-setup.git ~/herdr-setup
   cd ~/herdr-setup && git switch <ветка-компьютера> && ./sync.sh install
   ```
   Заменённые файлы сохраняются в `~/.config/herdr-app.backup-<время>/`.
   Моды подхватываются сразу; если активный layout не переключился —
   `ctrl-shift-l` → main-limits.
4. Ключи — в обычном терминале (не через `!` в Claude Code: там нет ввода):
   ```sh
   security add-generic-password -U -a "$USER" -s elevenlabs-api-key -w
   ```
   Cursor (`cursor-access-token`) и аккаунты Claude/Codex появляются после
   входа в сами программы.

## Защита от утечек

`.githooks/pre-commit` не даёт закоммитить строки, похожие на ключи/токены,
домашние пути и файлы состояния. `./sync.sh install` включает его
(`git config core.hooksPath .githooks`); на уже склонированном репо —
выполнить эту команду вручную.
