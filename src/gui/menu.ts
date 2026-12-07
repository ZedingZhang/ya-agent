import { Menu, type MenuItemConstructorOptions } from "electron";
import type { Language } from "./controller";

function applicationMenuTemplate(language: Language): MenuItemConstructorOptions[] {
  const label = (english: string, chinese: string): string => language === "zh-CN" ? chinese : english;
  const item = (role: MenuItemConstructorOptions["role"], english: string, chinese: string): MenuItemConstructorOptions =>
    ({ role, label: label(english, chinese) });
  const sep: MenuItemConstructorOptions = { type: "separator" };
  return [
    {
      label: "Ya",
      submenu: [
        item("about", "About Ya", "关于 Ya"), sep,
        item("services", "Services", "服务"), sep,
        item("hide", "Hide Ya", "隐藏 Ya"), item("hideOthers", "Hide Others", "隐藏其他应用"),
        item("unhide", "Show All", "全部显示"), sep,
        item("quit", "Quit Ya", "退出 Ya"),
      ],
    },
    { label: label("File", "文件"), submenu: [item("close", "Close Window", "关闭窗口")] },
    {
      label: label("Edit", "编辑"),
      submenu: [
        item("undo", "Undo", "撤销"), item("redo", "Redo", "重做"), sep,
        item("cut", "Cut", "剪切"), item("copy", "Copy", "复制"), item("paste", "Paste", "粘贴"),
        item("pasteAndMatchStyle", "Paste and Match Style", "粘贴并匹配样式"),
        item("delete", "Delete", "删除"), item("selectAll", "Select All", "全选"),
      ],
    },
    {
      label: label("View", "视图"),
      submenu: [
        item("reload", "Reload", "重新载入"), item("forceReload", "Force Reload", "强制重新载入"),
        item("toggleDevTools", "Toggle Developer Tools", "切换开发者工具"), sep,
        item("resetZoom", "Actual Size", "实际大小"), item("zoomIn", "Zoom In", "放大"),
        item("zoomOut", "Zoom Out", "缩小"), sep,
        item("togglefullscreen", "Toggle Full Screen", "切换全屏"),
      ],
    },
    {
      role: "windowMenu",
      label: label("Window", "窗口"),
      submenu: [
        item("minimize", "Minimize", "最小化"), item("zoom", "Zoom", "缩放"), sep,
        item("front", "Bring All to Front", "前置全部窗口"),
      ],
    },
  ];
}

export function installApplicationMenu(language: Language): void {
  Menu.setApplicationMenu(process.platform === "darwin" ? Menu.buildFromTemplate(applicationMenuTemplate(language)) : null);
}
