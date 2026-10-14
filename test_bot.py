"""Изолированные проверки: Telegram и AnyModel не вызываются, ключи не нужны."""

import asyncio
import json
import logging
import os
import unittest
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx

from bot import (
    API_URL,
    DEFAULT_MODEL,
    Config,
    ConfigurationError,
    ModelError,
    Runtime,
    SecretRedactingFormatter,
    build_application,
    extract_answer,
    on_text,
    request_answer,
    reset,
    show_id,
    split_telegram_text,
    start_health_server,
)

TEST_CONFIG = Config(
    telegram_token="123456789:TEST_TELEGRAM_TOKEN_NOT_REAL",
    api_key="test-api-key-not-real",
    allowed_user_ids=frozenset({101}),
)


def make_update(user_id=101, text="Привет!", chat_type="private"):
    placeholder = SimpleNamespace(edit_text=AsyncMock())
    message = SimpleNamespace(text=text, reply_text=AsyncMock(return_value=placeholder))
    return SimpleNamespace(
        effective_user=SimpleNamespace(id=user_id),
        effective_chat=SimpleNamespace(type=chat_type),
        effective_message=message,
    ), placeholder


def make_context(runtime):
    return SimpleNamespace(application=SimpleNamespace(bot_data={"runtime": runtime}))


class ConfigurationTests(unittest.TestCase):
    def test_empty_allowlist_is_closed_by_default(self):
        with patch.dict(
            os.environ,
            {"TELEGRAM_BOT_TOKEN": "test-token", "ANYMODEL_API_KEY": "test-key"},
            clear=True,
        ):
            config = Config.from_env()
        self.assertEqual(config.allowed_user_ids, frozenset())
        self.assertEqual(config.model, DEFAULT_MODEL)

    def test_multiple_ids(self):
        with patch.dict(
            os.environ,
            {
                "TELEGRAM_BOT_TOKEN": "test-token",
                "ANYMODEL_API_KEY": "test-key",
                "ALLOWED_USER_IDS": "101, 202;303\n404",
                "PORT": "9090",
            },
            clear=True,
        ):
            config = Config.from_env()
        self.assertEqual(config.allowed_user_ids, frozenset({101, 202, 303, 404}))
        self.assertEqual(config.port, 9090)

    def test_missing_keys_fail(self):
        with (
            patch.dict(os.environ, {}, clear=True),
            self.assertRaises(ConfigurationError),
        ):
            Config.from_env()

    def test_invalid_ids_fail(self):
        for ids in ("@username", "-100", "0"):
            with (
                self.subTest(ids=ids),
                patch.dict(
                    os.environ,
                    {
                        "TELEGRAM_BOT_TOKEN": "token",
                        "ANYMODEL_API_KEY": "key",
                        "ALLOWED_USER_IDS": ids,
                    },
                    clear=True,
                ),
                self.assertRaises(ConfigurationError),
            ):
                Config.from_env()

    def test_invalid_limits_fail(self):
        with (
            patch.dict(
                os.environ,
                {"TELEGRAM_BOT_TOKEN": "token", "ANYMODEL_API_KEY": "key", "PORT": "0"},
                clear=True,
            ),
            self.assertRaises(ConfigurationError),
        ):
            Config.from_env()


class TextAndLimitTests(unittest.TestCase):
    def test_split_unicode_without_loss(self):
        text = "Привет 🌍\n" * 2000
        chunks = split_telegram_text(text)
        self.assertEqual("".join(chunks), text)
        self.assertGreater(len(chunks), 1)
        for chunk in chunks:
            self.assertLessEqual(len(chunk.encode("utf-16-le")) // 2, 3500)

    def test_only_emoji(self):
        chunks = split_telegram_text("😀" * 5000)
        self.assertEqual("".join(chunks), "😀" * 5000)
        self.assertTrue(all(len(x.encode("utf-16-le")) // 2 <= 3500 for x in chunks))

    def test_response_formats(self):
        self.assertEqual(
            extract_answer({"choices": [{"message": {"content": " Ответ "}}]}), "Ответ"
        )
        self.assertEqual(
            extract_answer(
                {
                    "choices": [
                        {"message": {"content": [{"type": "text", "text": "Текст"}]}}
                    ]
                }
            ),
            "Текст",
        )
        self.assertEqual(
            extract_answer(
                {"choices": [{"message": {"content": None, "refusal": "Отказ"}}]}
            ),
            "Отказ",
        )

    def test_malformed_response(self):
        for payload in (
            {},
            {"choices": []},
            {"choices": [{"message": {"content": " "}}]},
            [],
        ):
            with self.subTest(payload=payload), self.assertRaises(ModelError):
                extract_answer(payload)

    def test_length_limit_notice(self):
        text = extract_answer(
            {"choices": [{"message": {"content": "Ответ"}, "finish_reason": "length"}]}
        )
        self.assertIn("лимит длины", text)

    def test_cooldown(self):
        runtime = Runtime(TEST_CONFIG)
        self.assertIsNone(runtime.reserve_request(101, 100))
        self.assertIsNotNone(runtime.reserve_request(101, 101))
        self.assertIsNone(runtime.reserve_request(101, 103))

    def test_hourly_limit_and_expiry(self):
        runtime = Runtime(replace(TEST_CONFIG, requests_per_hour=2))
        self.assertIsNone(runtime.reserve_request(101, 0))
        self.assertIsNone(runtime.reserve_request(101, 3))
        self.assertIn("за час", runtime.reserve_request(101, 6))
        self.assertIsNone(runtime.reserve_request(101, 3600))

    def test_log_redaction(self):
        formatter = SecretRedactingFormatter(
            [TEST_CONFIG.telegram_token, TEST_CONFIG.api_key]
        )
        record = logging.LogRecord(
            "test",
            logging.ERROR,
            "",
            1,
            "https://api.telegram.org/bot%s/getMe key=%s",
            (TEST_CONFIG.telegram_token, TEST_CONFIG.api_key),
            None,
        )
        result = formatter.format(record)
        self.assertNotIn(TEST_CONFIG.telegram_token, result)
        self.assertNotIn(TEST_CONFIG.api_key, result)
        self.assertIn("REDACTED", result)


class AsyncTests(unittest.IsolatedAsyncioTestCase):
    def make_runtime(self, handler, config=TEST_CONFIG):
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        self.addAsyncCleanup(client.aclose)
        return Runtime(config=config, client=client)

    async def test_api_payload_and_history(self):
        def handler(request):
            self.assertEqual(str(request.url), API_URL)
            self.assertEqual(
                request.headers["Authorization"], f"Bearer {TEST_CONFIG.api_key}"
            )
            body = json.loads(request.content)
            self.assertFalse(body["stream"])
            self.assertEqual(body["model"], DEFAULT_MODEL)
            self.assertEqual(body["max_tokens"], 1500)
            self.assertEqual(body["messages"][0]["role"], "system")
            self.assertEqual(
                body["messages"][-1], {"role": "user", "content": "Новый вопрос"}
            )
            self.assertEqual(body["messages"][1]["content"], "Старый вопрос")
            return httpx.Response(
                200, json={"choices": [{"message": {"content": "Ответ"}}]}
            )

        runtime = self.make_runtime(handler)
        runtime.histories[101] = [
            {"role": "user", "content": "Старый вопрос"},
            {"role": "assistant", "content": "Старый ответ"},
        ]
        self.assertEqual(await request_answer(runtime, 101, "Новый вопрос"), "Ответ")

    async def test_http_errors_do_not_echo_response_or_retry(self):
        for status in (400, 401, 402, 403, 404, 429, 500, 503):
            calls = []

            def handler(request, calls=calls, status=status):
                calls.append(request)
                return httpx.Response(status, text="PRIVATE_PROVIDER_DETAIL")

            runtime = self.make_runtime(handler)
            with self.subTest(status=status), self.assertRaises(ModelError) as error:
                await request_answer(runtime, 101, "Вопрос")
            self.assertNotIn("PRIVATE_PROVIDER_DETAIL", str(error.exception))
            self.assertEqual(len(calls), 1)

    async def test_timeout_has_no_retry(self):
        calls = []

        def handler(request):
            calls.append(request)
            raise httpx.ReadTimeout("timeout", request=request)

        runtime = self.make_runtime(handler)
        with self.assertRaises(ModelError):
            await request_answer(runtime, 101, "Вопрос")
        self.assertEqual(len(calls), 1)

    async def test_invalid_json(self):
        runtime = self.make_runtime(
            lambda request: httpx.Response(200, text="not json")
        )
        with self.assertRaises(ModelError):
            await request_answer(runtime, 101, "Вопрос")

    async def test_unauthorized_never_calls_api(self):
        def handler(request):
            self.fail("Unauthorized user must not call AnyModel")

        runtime = self.make_runtime(handler)
        update, _ = make_update(user_id=202)
        await on_text(update, make_context(runtime))
        update.effective_message.reply_text.assert_awaited_once()
        self.assertIn("закрыт", update.effective_message.reply_text.call_args.args[0])
        self.assertEqual(runtime.requests, {})

    async def test_empty_allowlist_never_calls_api(self):
        def handler(request):
            self.fail("Empty allowlist must deny everyone")

        runtime = self.make_runtime(
            handler, replace(TEST_CONFIG, allowed_user_ids=frozenset())
        )
        update, _ = make_update()
        await on_text(update, make_context(runtime))
        self.assertEqual(runtime.requests, {})

    async def test_group_never_calls_api(self):
        def handler(request):
            self.fail("Groups must not call AnyModel")

        runtime = self.make_runtime(handler)
        update, _ = make_update(chat_type="group")
        await on_text(update, make_context(runtime))
        update.effective_message.reply_text.assert_not_awaited()

    async def test_id_works_without_allowlist_or_api(self):
        runtime = Runtime(replace(TEST_CONFIG, allowed_user_ids=frozenset()))
        update, _ = make_update(user_id=202)
        await show_id(update, make_context(runtime))
        self.assertIn("202", update.effective_message.reply_text.call_args.args[0])
        self.assertIsNone(runtime.client)

    async def test_busy_user_never_calls_api(self):
        def handler(request):
            self.fail("Second request while busy must not call API")

        runtime = self.make_runtime(handler)
        runtime.busy.add(101)
        update, _ = make_update()
        await on_text(update, make_context(runtime))
        self.assertIn(
            "предыдущий", update.effective_message.reply_text.call_args.args[0]
        )

    async def test_success_keeps_bounded_history(self):
        runtime = self.make_runtime(
            lambda request: httpx.Response(
                200, json={"choices": [{"message": {"content": "Ответ"}}]}
            ),
            replace(TEST_CONFIG, history_pairs=1),
        )
        runtime.histories[101] = [
            {"role": "user", "content": "старое"},
            {"role": "assistant", "content": "старое"},
        ]
        update, placeholder = make_update(text="новое")
        await on_text(update, make_context(runtime))
        placeholder.edit_text.assert_awaited_once_with("Ответ")
        self.assertEqual(
            runtime.histories[101],
            [
                {"role": "user", "content": "новое"},
                {"role": "assistant", "content": "Ответ"},
            ],
        )
        self.assertNotIn(101, runtime.busy)

    async def test_failure_does_not_save_history(self):
        runtime = self.make_runtime(lambda request: httpx.Response(500))
        update, placeholder = make_update()
        await on_text(update, make_context(runtime))
        self.assertNotIn(101, runtime.histories)
        self.assertNotIn(101, runtime.busy)
        placeholder.edit_text.assert_awaited_once()

    async def test_reset_does_not_clear_rate_limit(self):
        runtime = Runtime(TEST_CONFIG)
        runtime.histories[101] = [{"role": "user", "content": "Текст"}]
        runtime.reserve_request(101, 100)
        update, _ = make_update()
        await reset(update, make_context(runtime))
        self.assertNotIn(101, runtime.histories)
        self.assertIn(101, runtime.requests)

    async def test_reset_during_request_is_deferred(self):
        runtime = Runtime(TEST_CONFIG)
        runtime.busy.add(101)
        runtime.histories[101] = [{"role": "user", "content": "Текст"}]
        update, _ = make_update()
        await reset(update, make_context(runtime))
        self.assertIn(101, runtime.histories)
        self.assertIn(
            "готовится", update.effective_message.reply_text.call_args.args[0]
        )

    async def test_long_input_never_calls_api(self):
        def handler(request):
            self.fail("Oversized input must not call API")

        runtime = self.make_runtime(handler, replace(TEST_CONFIG, max_input_chars=100))
        update, _ = make_update(text="x" * 101)
        await on_text(update, make_context(runtime))
        self.assertEqual(runtime.requests, {})
        self.assertIn("длинное", update.effective_message.reply_text.call_args.args[0])

    async def test_other_user_cannot_reset_history(self):
        runtime = Runtime(TEST_CONFIG)
        runtime.histories[101] = [{"role": "user", "content": "Текст"}]
        update, _ = make_update(user_id=202)
        await reset(update, make_context(runtime))
        self.assertIn(101, runtime.histories)

    async def test_history_is_isolated(self):
        def handler(request):
            messages = json.loads(request.content)["messages"]
            self.assertFalse(
                any(m["content"] == "private-owner-context" for m in messages)
            )
            return httpx.Response(
                200, json={"choices": [{"message": {"content": "Ответ"}}]}
            )

        runtime = self.make_runtime(
            handler, replace(TEST_CONFIG, allowed_user_ids=frozenset({101, 202}))
        )
        runtime.histories[101] = [{"role": "user", "content": "private-owner-context"}]
        await request_answer(runtime, 202, "Вопрос")

    async def test_health_endpoint(self):
        runtime = Runtime(
            replace(TEST_CONFIG, port=0)
        )  # 0: свободный порт только для теста.
        app = SimpleNamespace(running=False)
        server = start_health_server(app, runtime)
        port = server.server_address[1]
        try:
            async with httpx.AsyncClient(trust_env=False) as client:
                response = await client.get(f"http://127.0.0.1:{port}/healthz")
                self.assertEqual(response.status_code, 503)
                app.running = True
                response = await client.get(f"http://127.0.0.1:{port}/")
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json(), {"status": "ok"})
                self.assertNotIn(TEST_CONFIG.telegram_token, response.text)
                response = await client.get(f"http://127.0.0.1:{port}/unknown")
                self.assertEqual(response.status_code, 404)
                runtime.fatal_conflict = True
                response = await client.get(f"http://127.0.0.1:{port}/health")
                self.assertEqual(response.status_code, 503)
        finally:
            await asyncio.to_thread(server.shutdown)
            server.server_close()

    async def test_application_builds_without_network(self):
        app = build_application(Runtime(TEST_CONFIG))
        self.assertIs(app.bot_data["runtime"].config, TEST_CONFIG)
        self.assertGreater(len(app.handlers[0]), 0)
        # Закрываем созданные HTTP-клиенты, не выполняя initialize()/getMe.
        for (
            request
        ) in app.bot._request:  # Два клиента PTB: обычные запросы и getUpdates.
            await request.shutdown()


if __name__ == "__main__":
    unittest.main()
