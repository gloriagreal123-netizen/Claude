"""Приватный Telegram-бот → AnyModel Chat Completions.

Python 3.12+. Секреты читаются только из переменных окружения / локального .env.
Запуск: python bot.py
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
import sys
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import httpx
from dotenv import load_dotenv
from telegram import BotCommand, Update
from telegram.error import Conflict, InvalidToken, TelegramError
from telegram.ext import (
    Application,
    CommandHandler,
    ContextTypes,
    MessageHandler,
    filters,
)

LOGGER = logging.getLogger("anymodel_bot")
API_URL = "https://anymodel.org/v1/chat/completions"
DEFAULT_MODEL = "cc/claude-sonnet-4-6"
DEFAULT_SYSTEM_PROMPT = (
    "Ты полезный собеседник в Telegram. Отвечай по-русски, если пользователь "
    "не попросил другой язык. Отвечай ясно и по существу. "
    "Не утверждай, что выполнил действия или проверил источники, если этого не делал."
)


class ConfigurationError(ValueError):
    """Сообщения этого исключения не должны содержать значения секретов."""


class ModelError(Exception):
    """Безопасное для показа пользователю описание ошибки API."""


def read_int(name: str, default: int, minimum: int, maximum: int) -> int:
    raw = os.getenv(name, str(default)).strip() or str(default)
    try:
        number = int(raw)
    except ValueError:
        raise ConfigurationError(f"{name} должен быть целым числом.") from None
    if not minimum <= number <= maximum:
        raise ConfigurationError(f"{name} должен быть от {minimum} до {maximum}.")
    return number


@dataclass(frozen=True)
class Config:
    telegram_token: str
    api_key: str
    allowed_user_ids: frozenset[int]
    model: str = DEFAULT_MODEL
    system_prompt: str = DEFAULT_SYSTEM_PROMPT
    history_pairs: int = 6
    max_input_chars: int = 6000
    max_output_tokens: int = 1500
    requests_per_hour: int = 30
    min_request_interval: int = 3
    port: int = 8080

    @classmethod
    def from_env(cls) -> Config:
        telegram_token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
        api_key = os.getenv("ANYMODEL_API_KEY", "").strip()
        if not telegram_token:
            raise ConfigurationError(
                "Задайте TELEGRAM_BOT_TOKEN в настройках хостинга."
            )
        if not api_key:
            raise ConfigurationError("Задайте ANYMODEL_API_KEY в настройках хостинга.")

        raw_ids = os.getenv("ALLOWED_USER_IDS", "").strip()
        try:
            allowed_ids = frozenset(
                int(value) for value in re.split(r"[\s,;]+", raw_ids) if value
            )
        except ValueError:
            raise ConfigurationError(
                "ALLOWED_USER_IDS: нужны числовые Telegram ID через запятую, без @username."
            ) from None
        if any(user_id <= 0 for user_id in allowed_ids):
            raise ConfigurationError(
                "ALLOWED_USER_IDS: ID пользователей должны быть положительными."
            )

        # Пустой список НЕ открывает бота всем. Доступ к ИИ остаётся закрытым.
        return cls(
            telegram_token=telegram_token,
            api_key=api_key,
            allowed_user_ids=allowed_ids,
            model=os.getenv("ANYMODEL_MODEL", "").strip() or DEFAULT_MODEL,
            system_prompt=os.getenv("SYSTEM_PROMPT", "").strip()
            or DEFAULT_SYSTEM_PROMPT,
            history_pairs=read_int("MAX_HISTORY_PAIRS", 6, 1, 20),
            max_input_chars=read_int("MAX_INPUT_CHARS", 6000, 100, 20000),
            max_output_tokens=read_int("MAX_OUTPUT_TOKENS", 1500, 128, 8192),
            requests_per_hour=read_int("MAX_REQUESTS_PER_HOUR", 30, 1, 1000),
            min_request_interval=read_int("MIN_REQUEST_INTERVAL", 3, 1, 300),
            port=read_int("PORT", 8080, 1, 65535),
        )


@dataclass
class Runtime:
    config: Config
    client: httpx.AsyncClient | None = None
    histories: dict[int, list[dict[str, str]]] = field(default_factory=dict)
    busy: set[int] = field(default_factory=set)
    requests: dict[int, deque[float]] = field(default_factory=dict)
    last_request: dict[int, float] = field(default_factory=dict)
    fatal_conflict: bool = False

    def reserve_request(self, user_id: int, now: float) -> str | None:
        """Проверяет ограничения и учитывает попытку, в том числе неудачную."""
        recent = self.requests.setdefault(user_id, deque())
        while recent and now - recent[0] >= 3600:
            recent.popleft()
        if len(recent) >= self.config.requests_per_hour:
            return "Достигнут лимит запросов за час. Попробуйте позже."
        previous = self.last_request.get(user_id)
        if previous is not None and now - previous < self.config.min_request_interval:
            wait = math.ceil(self.config.min_request_interval - (now - previous))
            return f"Подождите {wait} сек. перед следующим запросом."
        recent.append(now)
        self.last_request[user_id] = now
        return None


def get_runtime(context: ContextTypes.DEFAULT_TYPE) -> Runtime:
    return context.application.bot_data["runtime"]


def is_private(update: Update) -> bool:
    return bool(update.effective_chat and update.effective_chat.type == "private")


def is_allowed(update: Update, runtime: Runtime) -> bool:
    return bool(
        is_private(update)
        and update.effective_user
        and update.effective_user.id in runtime.config.allowed_user_ids
    )


def extract_answer(payload: Any) -> str:
    try:
        choice = payload["choices"][0]
        message = choice["message"]
        content = message.get("content")
        if isinstance(content, str):
            text = content
        elif isinstance(content, list):
            text = "\n".join(
                item["text"]
                for item in content
                if isinstance(item, dict) and isinstance(item.get("text"), str)
            )
        else:
            text = message.get("refusal") or ""
        if not isinstance(text, str) or not text.strip():
            raise ValueError("empty content")
        text = text.strip()
        if choice.get("finish_reason") == "length":
            text += "\n\n[Достигнут лимит длины ответа. Можно попросить продолжить.]"
        return text
    except (KeyError, IndexError, TypeError, AttributeError, ValueError):
        raise ModelError(
            "AnyModel вернул пустой или неожиданный ответ. Проверьте доступность выбранной модели."
        ) from None


async def request_answer(runtime: Runtime, user_id: int, text: str) -> str:
    if runtime.client is None:
        raise ModelError("Бот ещё запускается. Попробуйте через несколько секунд.")
    config = runtime.config
    history = runtime.histories.get(user_id, [])[-config.history_pairs * 2 :]
    messages = [
        {"role": "system", "content": config.system_prompt},
        *history,
        {"role": "user", "content": text},
    ]
    # Без автоматического повтора: повтор POST может повторно списать токены.
    try:
        response = await runtime.client.post(
            API_URL,
            headers={"Authorization": f"Bearer {config.api_key}"},
            json={
                "model": config.model,
                "messages": messages,
                "stream": False,
                "max_tokens": config.max_output_tokens,
            },
        )
    except httpx.TimeoutException:
        raise ModelError(
            "Не дождался ответа AnyModel. Автоматически повторять запрос не буду: "
            "первый запрос уже мог быть оплачен. Попробуйте позже."
        ) from None
    except httpx.RequestError:
        raise ModelError(
            "Не удалось связаться с AnyModel. Проверьте сеть и попробуйте позже."
        ) from None

    status = response.status_code
    if status in (401, 403):
        raise ModelError(
            "Нет доступа к API или модели. Проверьте ANYMODEL_API_KEY и ANYMODEL_MODEL."
        )
    if status == 402:
        raise ModelError(
            "AnyModel вернул HTTP 402. Проверьте баланс и условия оплаты в кабинете."
        )
    if status == 404:
        raise ModelError(
            "AnyModel вернул HTTP 404. Проверьте идентификатор модели в ANYMODEL_MODEL."
        )
    if status == 429:
        raise ModelError("AnyModel ограничил частоту запросов. Попробуйте позже.")
    if status >= 500:
        raise ModelError("Ошибка на стороне AnyModel. Попробуйте позже.")
    if not 200 <= status < 300:
        # Не показываем сырой ответ: в нём могут быть чувствительные данные.
        raise ModelError(
            f"AnyModel вернул HTTP {status}. Проверьте настройки и доступ к модели."
        )
    try:
        payload = response.json()
    except ValueError:
        raise ModelError(
            "AnyModel вернул ответ не в формате JSON. Попробуйте позже."
        ) from None
    return extract_answer(payload)


def split_telegram_text(text: str, max_units: int = 3500) -> list[str]:
    """Делит текст с запасом к лимиту Telegram; emoji занимают 2 UTF-16 единицы."""
    if max_units < 2:
        raise ValueError("max_units must be at least 2")
    chunks: list[str] = []
    current: list[str] = []
    units = 0
    for character in text:
        width = 2 if ord(character) > 0xFFFF else 1
        if units + width > max_units:
            chunks.append("".join(current))
            current = []
            units = 0
        current.append(character)
        units += width
    if current:
        chunks.append("".join(current))
    return chunks


async def access_denied(update: Update) -> None:
    if is_private(update) and update.effective_message and update.effective_user:
        await update.effective_message.reply_text(
            "Это приватный бот. Доступ к ИИ для вашего аккаунта закрыт.\n"
            f"Ваш Telegram ID: {update.effective_user.id}"
        )


async def show_id(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    # Команда не обращается к AnyModel и доступна даже до настройки списка ID.
    if is_private(update) and update.effective_message and update.effective_user:
        await update.effective_message.reply_text(
            f"Ваш Telegram ID: {update.effective_user.id}"
        )


async def start(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    runtime = get_runtime(context)
    if not is_allowed(update, runtime):
        await access_denied(update)
        return
    if update.effective_message:
        await update.effective_message.reply_text(
            "Привет! Отправьте текст — я передам его модели через AnyModel.\n\n"
            "/reset — очистить контекст этого диалога\n"
            "/id — показать ваш Telegram ID\n"
            "/help — помощь\n\n"
            "Сообщения отправляются в AnyModel. Не присылайте пароли и другие секреты. "
            "Контекст хранится в памяти бота и исчезает при его перезапуске."
        )


async def reset(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    runtime = get_runtime(context)
    if not is_allowed(update, runtime):
        await access_denied(update)
        return
    user_id = update.effective_user.id
    if user_id in runtime.busy:
        await update.effective_message.reply_text(
            "Сейчас готовится ответ. Дождитесь его и повторите /reset."
        )
        return
    runtime.histories.pop(user_id, None)
    # /reset не сбрасывает ограничения частоты запросов.
    await update.effective_message.reply_text(
        "Контекст очищен. Можно начать новую тему."
    )


async def on_text(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    runtime = get_runtime(context)
    if not is_allowed(update, runtime):
        await access_denied(update)
        return
    message = update.effective_message
    if not message or not message.text:
        return
    user_id = update.effective_user.id
    text = message.text.strip()
    if not text:
        return
    if len(text) > runtime.config.max_input_chars:
        await message.reply_text(
            f"Слишком длинное сообщение. Лимит: {runtime.config.max_input_chars} символов."
        )
        return
    if user_id in runtime.busy:
        await message.reply_text("Я ещё готовлю предыдущий ответ. Дождитесь его.")
        return
    limit_message = runtime.reserve_request(user_id, time.monotonic())
    if limit_message:
        await message.reply_text(limit_message)
        return

    # До добавления в busy нет await: параллельные сообщения не запустят второй запрос.
    runtime.busy.add(user_id)
    placeholder = None
    try:
        placeholder = await message.reply_text("Думаю…")
        answer = await request_answer(runtime, user_id, text)
        chunks = split_telegram_text(answer)
        # Без parse_mode: символы Markdown/HTML не ломают отправку ответа.
        await placeholder.edit_text(chunks[0])
        for chunk in chunks[1:]:
            await message.reply_text(chunk)
        history = runtime.histories.get(user_id, []) + [
            {"role": "user", "content": text},
            {"role": "assistant", "content": answer},
        ]
        runtime.histories[user_id] = history[-runtime.config.history_pairs * 2 :]
    except ModelError as error:
        LOGGER.warning("Запрос к модели не выполнен: %s", error)
        if placeholder:
            await placeholder.edit_text(str(error))
        else:
            await message.reply_text(str(error))
    except TelegramError as error:
        LOGGER.warning(
            "Не удалось доставить ответ в Telegram (%s).", type(error).__name__
        )
    except Exception as error:  # noqa: BLE001 -- граница обработчика, без утечки данных в логи.
        # Не логируем содержимое запроса/ответа или произвольные тексты исключений.
        LOGGER.error("Неожиданная ошибка обработчика (%s).", type(error).__name__)
        if placeholder:
            await placeholder.edit_text(
                "Внутренняя ошибка бота. Проверьте журнал запуска."
            )
    finally:
        runtime.busy.discard(user_id)


async def unsupported(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not is_allowed(update, get_runtime(context)):
        await access_denied(update)
        return
    if update.effective_message:
        await update.effective_message.reply_text(
            "Пока я принимаю только текст. Для справки отправьте /help."
        )


async def on_error(update: object, context: ContextTypes.DEFAULT_TYPE) -> None:
    runtime = get_runtime(context)
    if isinstance(context.error, Conflict):
        runtime.fatal_conflict = True
        LOGGER.error(
            "Telegram сообщил Conflict: запущена ещё одна копия бота или настроен webhook. "
            "Оставьте одну копию и перезапустите сервис."
        )
        context.application.stop_running()
    else:
        LOGGER.warning("Ошибка Telegram (%s).", type(context.error).__name__)


async def post_init(application: Application) -> None:
    runtime: Runtime = application.bot_data["runtime"]
    runtime.client = httpx.AsyncClient(
        timeout=httpx.Timeout(90.0, connect=15.0),
        limits=httpx.Limits(max_connections=4, max_keepalive_connections=2),
        follow_redirects=False,
    )
    try:
        await application.bot.set_my_commands(
            [
                BotCommand("start", "Начать диалог"),
                BotCommand("reset", "Очистить контекст"),
                BotCommand("id", "Узнать свой Telegram ID"),
                BotCommand("help", "Помощь"),
            ]
        )
    except TelegramError as error:
        LOGGER.warning("Не удалось обновить меню команд (%s).", type(error).__name__)
    LOGGER.info(
        "Бот запущен. Режим: приватный. Разрешено пользователей: %s.",
        len(runtime.config.allowed_user_ids),
    )
    if not runtime.config.allowed_user_ids:
        LOGGER.warning(
            "ALLOWED_USER_IDS пуст: запросы к ИИ запрещены всем. "
            "Отправьте боту /id, добавьте свой ID и перезапустите сервис."
        )


async def post_shutdown(application: Application) -> None:
    runtime: Runtime = application.bot_data["runtime"]
    if runtime.client:
        await runtime.client.aclose()


def build_application(runtime: Runtime) -> Application:
    application = (
        Application.builder()
        .token(runtime.config.telegram_token)
        .concurrent_updates(4)
        .connect_timeout(15)
        .read_timeout(30)
        .get_updates_read_timeout(40)
        .post_init(post_init)
        .post_shutdown(post_shutdown)
        .build()
    )
    application.bot_data["runtime"] = runtime
    private = filters.ChatType.PRIVATE
    application.add_handler(CommandHandler("id", show_id, filters=private))
    application.add_handler(CommandHandler(["start", "help"], start, filters=private))
    application.add_handler(CommandHandler("reset", reset, filters=private))
    application.add_handler(
        MessageHandler(private & filters.TEXT & ~filters.COMMAND, on_text)
    )
    application.add_handler(MessageHandler(private, unsupported))
    application.add_error_handler(on_error)
    return application


def start_health_server(
    application: Application, runtime: Runtime
) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path.split("?", 1)[0] not in ("/", "/health", "/healthz"):
                self.send_response(404)
                self.end_headers()
                return
            ready = application.running and not runtime.fatal_conflict
            body = json.dumps({"status": "ok" if ready else "starting"}).encode("utf-8")
            self.send_response(200 if ready else 503)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: Any) -> None:
            return

    server = ThreadingHTTPServer(("0.0.0.0", runtime.config.port), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, name="health", daemon=True).start()
    LOGGER.info("HTTP health endpoint: 0.0.0.0:%s/healthz", runtime.config.port)
    return server


class SecretRedactingFormatter(logging.Formatter):
    def __init__(self, secrets: list[str]) -> None:
        super().__init__("%(asctime)s | %(levelname)s | %(name)s | %(message)s")
        self.secrets = [value for value in secrets if value]

    def format(self, record: logging.LogRecord) -> str:
        result = super().format(record)
        for secret in self.secrets:
            result = result.replace(secret, "[REDACTED]")
        return re.sub(r"bot\d{5,}:[A-Za-z0-9_-]{10,}", "bot[REDACTED]", result)


def configure_logging() -> None:
    handler = logging.StreamHandler()
    handler.setFormatter(
        SecretRedactingFormatter(
            [os.getenv("TELEGRAM_BOT_TOKEN", ""), os.getenv("ANYMODEL_API_KEY", "")]
        )
    )
    logging.basicConfig(level=logging.INFO, handlers=[handler], force=True)
    # httpx INFO содержит Telegram URL с токеном — такие записи не нужны.
    for name in ("httpx", "httpcore", "telegram", "apscheduler"):
        logging.getLogger(name).setLevel(logging.WARNING)


def main() -> int:
    load_dotenv(override=False)
    configure_logging()
    try:
        runtime = Runtime(Config.from_env())
    except ConfigurationError as error:
        LOGGER.error("Ошибка настройки: %s", error)
        return 1

    # Явный цикл совместим и с Python 3.12, и с более новыми версиями.
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    server = None
    try:
        application = build_application(runtime)
        server = start_health_server(application, runtime)
        application.run_polling(
            poll_interval=0.5,
            timeout=25,
            bootstrap_retries=0,
            # Не отвечаем за деньги на сообщения, накопившиеся во время простоя.
            drop_pending_updates=True,
            allowed_updates=[Update.MESSAGE],
            close_loop=True,
        )
        return 1 if runtime.fatal_conflict else 0
    except InvalidToken:
        LOGGER.error("Telegram отклонил токен. Проверьте TELEGRAM_BOT_TOKEN.")
        return 1
    except TelegramError as error:
        LOGGER.error("Не удалось запустить Telegram-бота (%s).", type(error).__name__)
        return 1
    except OSError:
        LOGGER.error(
            "Не удалось открыть HTTP-порт. Проверьте PORT и настройки сервиса."
        )
        return 1
    finally:
        if server:
            server.shutdown()
            server.server_close()
        if not loop.is_closed():
            if runtime.client and not runtime.client.is_closed:
                loop.run_until_complete(runtime.client.aclose())
            loop.close()


if __name__ == "__main__":
    sys.exit(main())
