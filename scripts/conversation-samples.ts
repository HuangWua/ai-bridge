import { conversationResult, deliveryNotice, deliverySummary, fileFailureText, handoffMessage } from "../src/presentation/conversation.js";

// The preview has no channel, credentials, session data or model. A repeated
// identifier replaces the same bubble, as in the live cumulative stream.
function samples(proactive: boolean) {
  const user = (id: string, text: string, note = "用户发来一条消息") => ({ id, text, role: "user", note });
  const reply = (id: string, text: string, note: string, count = 0) =>
    ({ id, role: "reply", text: conversationResult(text, count).payload, note });
  const file = (id: string, text: string, note: string) => ({ id, role: "file", text, note });
  const first = "本月新增 18 家供应商。";
  const report = first + "\n\n其中 15 家已完成准入，另外 3 家还在补充资质。";
  return [
    { id: "supplement", name: "处理中补充", steps: [
      user("u1", "把这次的供应商进度写成周报。"),
      reply("r1", first, "在第一条消息下显示已核实的段落"),
      user("u2", "再补一句还有几家在准备资料。", "新要求接入原任务"),
      reply("r1", "已收到补充，接着往下处理。", "收起旧回复，后续内容跟随新消息"),
      reply("r2", first, "同一任务在最新消息下继续"),
      reply("r2", report, "更新同一条回复，正文就地补全"),
    ] },
    { id: "short", name: "直接回答", steps: [
      user("u1", "把“会议的时间调整到了明天上午九点”改简短些。"),
      reply("r1", "会议改到明早九点。", "快速完成时只显示答案"),
    ] },
    { id: "clarify", name: "追问与续答", steps: [
      user("u1", "统计附件里每月的订单金额。"),
      reply("r1", "金额按含税价还是未税价？", "等用户回复，释放执行名额"),
      user("u2", "按含税价。", "回复后恢复同一任务"),
      reply("r2", "按含税价计算，1 月 300.00 元，2 月 450.00 元。", "在最新消息下回复"),
    ] },
    { id: "delivery", name: "文件与补发", steps: [
      user("u1", "给我一份 Excel 汇总和 Word 说明。"),
      reply("r1", "已回读生成的文件。", "检查输出文件"),
      reply("r1", "汇总了 2 个月的订单，合计 750.00 元。", "正文完成后逐份发送", 2),
      file("f1", "说明.docx", "Excel 上传超时，Word 独立发送"),
      reply("r2", deliveryNotice([fileFailureText("汇总.xlsx", "upload-timeout", false)], ["说明.docx"]), "已确认未发出，提示单独领取"),
      user("u2", "补发 Excel", "指定一份原件"),
      file("f2", "汇总.xlsx", "只补发这一份，不重新计算"),
    ] },
    { id: "uncertain", name: "回执不明", steps: [
      user("u1", "发我本月的汇总表。"),
      reply("r1", "本月合计 450.00 元。", "开始发送文件", 1),
      ...(proactive ? [reply("r2", fileFailureText("汇总.xlsx", "", true), "回执不明，保留原件并提醒核对")] :
        [user("u2", "查看进度", "回执不明，用户主动查询"),
          reply("r2", deliverySummary("已完成", "UNCERTAIN", [{ name: "汇总.xlsx", status: "UNCERTAIN" }]), "只在原私聊回复，避免重复发送")]),
    ] },
    { id: "long", name: "长任务", steps: [
      user("u1", "核对这三张表的订单差异。"),
      reply("r1", "已读取 3 份附件。", "显示已完成的操作"),
      reply("r1", "已读取 3 份附件。\n\n" + handoffMessage(proactive), "回复窗口即将结束，任务继续"),
      ...(!proactive ? [user("u2", "查看结果", "被动回复需要一条新消息")] : []),
      reply("r2", "三张表中共有 2 个重复单号，金额一致。", proactive ? "完成后通知原私聊" : "返回已完成的结果"),
    ] },
    { id: "oversize", name: "长正文", steps: [
      user("u1", "请把每一项检查结果整理给我。"),
      reply("r1", "共完成 80 项检查，详细记录已整理好。\n\n" + "合成的检查说明。".repeat(1000), "展示完整段落和全文入口", 1),
      file("f1", "result.md", "原文按附件交付"),
    ] },
  ];
}
process.stdout.write(JSON.stringify({ passive: samples(false), proactive: samples(true) }));
