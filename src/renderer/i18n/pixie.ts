import { acceptDomainUpdate } from "./registry";

export const en = {
  pixie: {
    title: "Pixie",
    canvasId: "Canvas {id}",
    openDelegation: "Open {canvas} › {task}",
    missingProject: "The project for this task is unavailable.",
    missingNode: "This task’s node is unavailable in the canvas.",
    placeholder: "Chat with Pixie…",
    preparing: "Preparing Pixie…",
    retryHint: "Pixie failed to start",
    newSession: "New conversation",
    history: "Conversations",
    historyEmpty: "No saved conversations yet",
    collapse: "Collapse",
    resize: "Resize Pixie panel",
    resizeHint: "Drag to resize; double-click to reset width",
    retry: "Retry",
    configureModels: "Configure models",
    dragHint: "Drag to move",
    open: "Click to chat",
    menuOpen: "Open conversation",
    menuSettings: "Pixie settings",
    menuHide: "Hide floating companion",
  },
};

export const zhCN: typeof en = {
  pixie: {
    title: "精灵",
    canvasId: "画布 {id}",
    openDelegation: "打开 {canvas} › {task}",
    missingProject: "此任务所属的项目当前不可用。",
    missingNode: "此任务的节点当前在画布中不可用。",
    placeholder: "和 Pixie 聊聊……",
    preparing: "正在准备 Pixie…",
    retryHint: "Pixie 启动失败",
    newSession: "新对话",
    history: "历史对话",
    historyEmpty: "还没有保存的对话",
    collapse: "收起",
    resize: "调整 Pixie 面板宽度",
    resizeHint: "拖动调整宽度，双击恢复默认宽度",
    retry: "重试",
    configureModels: "配置模型",
    dragHint: "拖动可移动位置",
    open: "点击开始对话",
    menuOpen: "打开对话",
    menuSettings: "精灵设置",
    menuHide: "隐藏悬浮精灵",
  },
};

if (import.meta.hot) import.meta.hot.accept(acceptDomainUpdate(en));
