export function isTidyRequest(prompt: string): boolean {
  const request = prompt.trim().replace(/[。.!！]$/u, "");
  return (
    /^(?:请|麻烦)?(?:帮我)?(?:继续|重新|深度)?(?:整理|回顾)(?:一下|下)?(?:当前|这个)?(?:项目)?(?:的)?(?:记忆|memory)$/iu.test(
      request,
    ) ||
    /^(?:please )?(?:(?:tidy|(?:continue|resume) tidying)(?: up)? (?:the )?(?:project )?memory|(?:(?:continue|resume) (?:the )?)?memory tidy[- ]?up)$/i.test(
      request,
    )
  );
}

const readOnly =
  /(?:^|[，,。！!\n][ \t]*)(?:(?:请|麻烦)?只读(?:检查|核实|核对|查询|回答|查看|分析|审查|确认|模式|[\s，,。！!：:]|$)|(?:please )?read[- ]only(?: (?:check|review|request|mode|audit)\b|[.,!:]|$))/i;
const session = /(?:会话|对话|聊天)|\b(?:chat|session|conversation)s?\b/i;
const turn = /(?:本|这)(?:一)?(?:条|个|轮|次)(?:消息|请求|问题|内容|输入)|\bthis (?:message|request|turn|prompt)\b/i;
const noMemory =
  /(?:不要|别|不许|不用|无需|禁止)(?:再)?(?:(?:把|将)[^。！？\n]{1,48})?(?:记住|记忆|(?:加入|写入|记入|记录|保存|存入|修改|更新|添加)(?:到|进)?(?:项目|长期)?记忆)|(?:撤销|撤回|删除|清除)[^。！？\n]{0,48}记忆/;
const noMemoryEnglish =
  /\b(?:do not|don['’]?t|never)\s+(?:remember|memorize|(?:write|save|store|commit|add|update)[^.!?\n]{0,48}\bmemory)\b|^(?:please )?no memory[.!]?$/i;
// Generic storage verbs need an explicit message or conversation as their object.
const noRecord =
  /(?:不要|别|不许|不用|无需|禁止)(?:再)?(?:保存|存储|记录|保留)(?=本|这|所有|任何|会话|聊天|对话|[\s，,。！!]|$)|忘记|\b(?:(?:do not|don['’]?t|never)\s+(?:save|store|retain|record)(?= (?:this|our|the|any|anything|all)\b|[.,!]|$)|forget)\b/i;

export function memoryOptOut(text: string): "session" | "turn" | undefined {
  const only = readOnly.test(text);
  const whole = session.test(text);
  const single = turn.test(text);
  if (noMemory.test(text) || noMemoryEnglish.test(text) || ((whole || single) && noRecord.test(text))) {
    if (whole) return "session";
    return only || single ? "turn" : "session";
  }
  return only ? "turn" : undefined;
}
