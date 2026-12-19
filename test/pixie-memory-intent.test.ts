import assert from "node:assert/strict";
import test from "node:test";
import { isTidyRequest, memoryOptOut } from "../src/core/pixie/pixie-memory-intent.js";

test("standalone requests can continue or restart a memory review", () => {
  for (const text of [
    "继续整理项目记忆",
    "请帮我继续整理一下项目记忆。",
    "继续整理记忆",
    "重新整理项目记忆",
    "帮我回顾一下项目记忆",
    "Continue tidying project memory",
    "Please resume the memory tidy-up.",
  ])
    assert.equal(isTidyRequest(text), true, text);
  for (const text of [
    "继续整理",
    "不要继续整理项目记忆",
    "继续整理项目记忆？",
    "帮我回顾一下项目记忆，只读",
    "How do I continue tidying project memory?",
    "Please do not tidy up project memory.",
    "示例\n继续整理项目记忆",
  ])
    assert.equal(isTidyRequest(text), false, text);
});

test("session-wide opt-outs include withdrawals after an earlier decision", () => {
  for (const text of [
    "不要记住本次会话的任何内容，包括刚才提到的团体预约规则。请撤销本次会话全部记忆。",
    "这次对话不要加入记忆。",
    "禁止记住本次会话",
    "不要把本次聊天的内容写入项目记忆。",
    "不要保存到项目记忆",
    "请撤回本次对话的记忆",
    "只读检查。不要记住整段对话。",
    "Don't remember this chat.",
    "Never save this conversation.",
    "Forget everything from this session.",
    "No memory.",
  ])
    assert.equal(memoryOptOut(text), "session", text);
});

test("read-only and single-message exclusions leave other turns eligible", () => {
  for (const text of [
    "只读核实",
    "只读检查，不要修改记忆",
    "这条消息不要写入记忆",
    "不要记住本条消息。",
    "Read-only check",
    "Don't store this message in memory.",
  ])
    assert.equal(memoryOptOut(text), "turn", text);
});

test("storage and read-only business requirements stay eligible", () => {
  for (const text of [
    "所有月报从只读副本获取数据",
    "只读用户能访问报表。",
    "退出预约页时不要保存筛选条件",
    "在本次会话中不要保存筛选条件。",
    "The file is read-only.",
    "Do not save search filters when closing the tab.",
    "Use a read-only replica.",
    "Read-only accounts can search.",
  ])
    assert.equal(memoryOptOut(text), undefined, text);
});
