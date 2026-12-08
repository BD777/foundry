import type { common as en } from "../en/common";
import type { Translation } from "../../translation";

export const common: Translation<typeof en> = {
  compactTime: {
    now: "刚刚",
    minute: "{{count}}分钟",
    hour: "{{count}}小时",
    day: "{{count}}天",
  },
  compactCountdown: {
    days: "{{days}}天{{hours}}小时",
    hours: "{{hours}}小时{{minutes}}分",
    minutes: "{{minutes}}分钟",
    lessThanMinute: "<1分钟",
  },
  actions: {
    copyFailed: "无法复制到剪贴板",
    save: "保存",
    saving: "正在保存…",
    cancel: "取消",
    copy: "复制",
    copied: "已复制",
    retry: "重试",
    refresh: "刷新",
    close: "关闭",
    pleaseWait: "请稍候…",
  },
  states: {
    loading: "正在加载…",
    saving: "正在保存…",
  },
  roles: {
    admin: "管理员",
    member: "成员",
    viewer: "查看者",
    maintainer: "维护者",
    owner: "所有者",
  },
  roleNouns: {
    admin: "管理员",
    member: "成员",
    viewer: "查看者",
    maintainer: "维护者",
    owner: "所有者",
  },
  access: {
    denied: "你在这个工作区是{{have}}；这项操作需要{{need}}或更高的角色。",
  },
  errors: {
    serverUnreachable: "Foundry 服务器没有响应，请重试。",
  },
  language: {
    label: "语言",
    followBrowser: "跟随浏览器",
    en: "English",
    "zh-CN": "简体中文",
  },
};
