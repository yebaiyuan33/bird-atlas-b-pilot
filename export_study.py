"""Export a consistent local snapshot of the B pilot for the researcher."""
import argparse
import csv
import json
import os
import sqlite3
from collections import Counter
from contextlib import closing
from datetime import datetime
from pathlib import Path
from server import default_data_dir


ACTION = {
    "session_start": "开始自主浏览", "session_end": "结束自主浏览",
    "page_enter": "进入图谱", "page_leave": "离开页面",
    "visibility_hidden": "页面转入后台", "visibility_visible": "页面恢复可见",
    "initial_state": "界面初始状态", "navigation": "切换浏览位置",
    "filter_change": "更改筛选", "search": "检索", "sort_change": "切换排序",
    "zoom_change": "切换缩放", "ring_preview": "色环预览",
    "detail_open": "打开物种详情", "detail_close": "结束本次详情访问",
    "detail_view": "切换详情视图", "colour_select": "选取颜色",
    "colour_preview": "预览颜色", "scroll_summary": "滚动浏览",
    "interaction_error": "操作未成功", "end_prompt": "打开结束确认",
    "end_cancel": "取消结束", "end_confirm": "确认结束",
    "navigation_action": "操作图谱导航", "analysis_selection": "选择分析对象",
}
SOURCE = {
    "catalog_photo": "总览照片", "group_photo": "分组照片", "analysis_ring": "分析页色环",
    "habitat_intersection": "生境交集", "restored": "恢复页面", "default": "默认状态",
    "toolbar": "检索栏", "colours": "色彩排序", "family_directory": "科名录",
    "category_control": "分类控件", "category_order": "分类排列", "family_order": "科排列",
    "view_switch": "图谱与分析切换", "arrangement": "组织方式", "group": "分组",
    "level_view": "保护等级视图", "order": "目筛选", "family": "科筛选",
    "hueFilter": "颜色筛选", "levelFilter": "等级筛选", "ecology": "生态筛选",
    "reset": "重置", "filter": "筛选栏", "atlas": "图谱", "analysis": "分析页",
    "home": "首页", "homeTitle": "返回首页", "locate": "定位匹配",
}
FIELDS = {
    "group": "分组", "arrangement": "组织方式", "view": "视图", "input": "操作方式",
    "visible": "页面可见", "reason": "原因", "previous": "原值", "next": "新值",
    "from": "变更前", "to": "变更后", "matches": "匹配数", "match_count": "匹配数",
    "duration_ms": "持续毫秒", "hex": "色值", "sort": "排序", "field": "字段",
    "value": "值", "control": "控件", "action": "动作", "result_count": "结果数",
    "group_type": "分组方式", "order": "目", "family": "科", "level": "保护等级",
    "hue": "色相", "habitat": "生境", "province": "省份", "query_length": "检索字数",
    "colour_sort": "色彩排序", "family_order": "科排列", "display": "表征",
    "previous_view": "原视图", "previous_arrangement": "原组织方式", "previous_group": "原分组",
    "kind": "预览方式", "first_bird_id": "首个物种", "last_bird_id": "末个物种",
    "segment_count": "经过环段数", "image_mode": "图像模式", "color_index": "颜色索引",
    "selected": "已选", "original_source": "原入口", "entry_source": "详情入口",
    "region": "位置", "zoom": "缩放", "visible_ms": "页面可见毫秒", "restored": "恢复访问",
}
VALUES = {
    "overview": "总览", "analysis": "分析页", "catalog": "图录", "grid": "总览网格",
    "orders": "按目", "families": "按科", "habitats": "按生境", "provinces": "按省份",
    "light": "明→暗", "warm": "暖→冷", "hue": "色相", "chroma": "彩度",
    "photo": "照片", "photos": "照片", "original": "原图", "reconstruction": "五色重构",
    "mouse": "鼠标", "keyboard": "键盘", "touch": "触控", "participant": "主动结束",
    "time_limit": "达到上限", "sweep": "快速掠过", "segment": "单段",
    "study_stop": "本场结束", "page_leave": "离开页面", "return_button": "返回按钮",
    "escape": "Esc 键", "dialog_close": "关闭详情", "replaced": "切换物种",
    "pointer": "指针", "hidden": "页面隐藏", "next_segment": "移至下一环段",
    "count": "按数量", "taxonomy": "按分类", "unknown": "未识别", **SOURCE,
}


def explain(value):
    if isinstance(value, dict):
        return "，".join(f"{FIELDS.get(k, k)}={explain(v)}" for k, v in value.items())
    if isinstance(value, list):
        return "、".join(explain(v) for v in value)
    if isinstance(value, bool):
        return "是" if value else "否"
    return VALUES.get(str(value), str(value)) if value is not None else ""


def seconds(ms):
    return round(ms / 1000, 3) if ms is not None else ""


def sec_label(ms):
    return f"{ms // 60000:02d}:{(ms // 1000) % 60:02d}.{ms % 1000:03d}"


def analyse(session, events):
    ended = session["end_t_ms"]
    limit = ended if ended is not None else (events[-1]["t_ms"] if events else 0)
    status = {"registered": "已登记未开始", "active": "尚未结束", "ended": "已结束"}[session["status"]]
    notes = []
    if session["status"] == "ended" and session["finalized_at_ms"] is None:
        notes.append("到时未收到结束确认，可能中断")
    if events:
        seqs = [event["seq"] for event in events]
        if seqs[0] not in (0, 1) or seqs[-1] - seqs[0] + 1 != len(seqs):
            notes.append("操作序号有缺口")
        if not any(event["event_type"] == "page_enter" for event in events):
            notes.append("缺少进入页面记录")
    elif session["started_at_ms"] is not None:
        notes.append("未收到操作记录")
    rows, visits = [], []
    active = None
    page_open = False
    foreground = False
    confirming_exit = False
    visible_ms = last = 0

    def accumulate(now):
        nonlocal visible_ms, last
        if foreground:
            visible_ms += now - last
            if active is not None and not confirming_exit:
                active["visible_ms"] += now - last
        last = now

    def close(at, reason, observed=True, resumable=False):
        nonlocal active
        if active is not None:
            active.update(end=at, reason=reason, resumable=resumable)
            if not observed:
                active["visible_ms"] = None
            visits.append(active)
            active = None

    previous_seq = None
    end_signal = False
    for event in events:
        raw_t = event["t_ms"]
        kind = event["event_type"]
        data = json.loads(event["data_json"])
        gap = previous_seq is not None and event["seq"] != previous_seq + 1
        previous_seq = event["seq"]
        if raw_t < last:
            notes.append("操作时标发生倒序")
        t = min(limit, max(last, raw_t))
        repeated_enter = kind == "page_enter" and page_open
        if repeated_enter:
            notes.append("再次进入前缺少离开页面记录")
        if repeated_enter or gap or raw_t < last:
            # No evidence that the previous document or dialog stayed visible
            # between these events. Re-establish visibility at the next enter.
            close(None, "访问中断，未确认结束", observed=False)
            last = t
            foreground = False
        else:
            accumulate(t)
        end_signal = False
        bird = data.get("bird_id")
        bird_name = data.get("bird_name", "")
        source = data.get("source", "")
        rows.append((event["seq"], sec_label(raw_t), ACTION.get(kind, kind), bird, bird_name,
                     SOURCE.get(source, source), explain({k: v for k, v in data.items()
                         if k not in ("bird_id", "bird_name", "source", "visit_id", "segments") and v not in ("", None)}),
                     kind, event["data_json"]))
        if kind == "page_enter":
            page_open = True
            foreground = data.get("visible", True)
            confirming_exit = False
        elif kind == "end_prompt":
            confirming_exit = True
        elif kind == "end_cancel":
            confirming_exit = False
        elif kind == "end_confirm":
            end_signal = session["reason"] == "participant" and t == ended
        elif kind in ("page_leave", "visibility_hidden"):
            foreground = False
            if kind == "page_leave":
                page_open = False
                # Older rows may omit the reason. A navigation leave alone
                # does not prove that the timed session ended in that document.
                end_signal = t == ended and data.get("reason") in (None, "", session["reason"])
                close(t, "离开页面", resumable=True)
        elif kind == "visibility_visible":
            foreground = page_open
        elif kind == "detail_open":
            if bird is None:
                notes.append("详情打开缺少物种编号")
                continue
            if active is not None:
                if active["visit_id"] and active["visit_id"] == data.get("visit_id"):
                    if str(active["bird"]) != str(bird):
                        notes.append("同一访问编号对应不同物种")
                    continue
                if active["visit_id"] and data.get("visit_id"):
                    notes.append("详情切换前缺少关闭记录")
                    close(None, "详情切换前未确认结束", observed=False)
                else:
                    close(t, "切换物种")
            if (data.get("restored") and data.get("visit_id") and visits and
                    visits[-1]["resumable"] and
                    visits[-1]["visit_id"] == data["visit_id"] and str(visits[-1]["bird"]) == str(bird)):
                active = visits.pop()
                continue
            active = dict(bird=bird, name=bird_name, source=SOURCE.get(source, source),
                          start=t, visible_ms=0, visit_id=data.get("visit_id"))
        elif kind == "detail_close":
            if active is None:
                notes.append("详情关闭缺少对应的打开记录")
                continue
            if (active["visit_id"] or data.get("visit_id")) and active["visit_id"] != data.get("visit_id"):
                notes.append("详情关闭与打开的访问编号不一致")
                close(None, "访问编号不一致", observed=False)
                continue
            if bird is not None and str(bird) != str(active["bird"]):
                notes.append("详情关闭对象与打开对象不一致")
                close(None, "关闭对象不一致", observed=False)
                continue
            close(t, explain(data.get("reason") or "关闭详情"), resumable=data.get("reason") == "page_leave")
    # A server receipt can be sent after a crash. Never extrapolate from
    # the final observed event to a later receipt or deadline.
    if ended is not None and events and not end_signal:
        notes.append("缺少浏览结束时的页面记录")
    if active is not None:
        if not end_signal or notes:
            close(None, "最后一次访问未确认结束", observed=False)
        else:
            close(limit, "浏览结束")
    use_metrics = session["status"] == "ended" and not notes
    distinct = len({v["bird"] for v in visits})
    total = sum(v["visible_ms"] for v in visits if v["visible_ms"] is not None)
    summary = (status, explain(session["reason"]), seconds(ended),
               seconds(visible_ms) if use_metrics else "", distinct if use_metrics else "",
               len(visits) if use_metrics else "", seconds(total) if use_metrics else "",
               round(total / len(visits) / 1000, 3) if use_metrics and visits else "",
               round(total / visible_ms, 6) if use_metrics and visible_ms else "",
               len(events), "；".join(dict.fromkeys(notes)) or ("完整" if use_metrics else status))
    return rows, visits, summary


def safe_cell(value):
    if isinstance(value, str) and value.lstrip().startswith(("=", "+", "-", "@")):
        return "'" + value
    return value


def write_csv(path, header, rows):
    with path.open("w", encoding="utf-8-sig", newline="") as out:
        writer = csv.writer(out)
        writer.writerow(header)
        writer.writerows([safe_cell(value) for value in row] for row in rows)


def reader(path):
    conn = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def export(directory, output, with_identities=False):
    base = ["参与者编号", "场次编号", "条件"]
    history, detail_rows, summaries = [], [], []
    with closing(reader(directory / "research.sqlite3")) as conn:
        conn.execute("BEGIN")
        for s in conn.execute("SELECT * FROM sessions ORDER BY registered_at_ms,session_id"):
            key = [s["participant_id"], s["session_id"], s["condition"]]
            events = conn.execute("SELECT * FROM events WHERE session_id=? ORDER BY seq", (s["session_id"],)).fetchall()
            rows, visits, summary = analyse(s, events)
            if s["started_at_ms"] is not None:
                history.append([*key,"",sec_label(0),"开始自主浏览","","","","界面准备就绪","session_start",""])
            history.extend([*key,*r] for r in rows)
            if s["end_t_ms"] is not None:
                history.append([*key,"",sec_label(s["end_t_ms"]),"结束自主浏览","","","",
                                summary[-1] if s["finalized_at_ms"] is None else explain(s["reason"]),
                                "session_end",""])
            repeats = Counter()
            for n, v in enumerate(visits, 1):
                repeats[v["bird"]] += 1
                detail_rows.append([*key,n,v["bird"],v["name"],v["source"],repeats[v["bird"]],
                                    seconds(v["start"]),seconds(v["end"]),seconds(v["visible_ms"]),v["reason"],summary[-1]])
            summaries.append([*key,*summary])
    output.mkdir(parents=True, exist_ok=False)
    write_csv(output/"01-参与者指标汇总.csv", [*base,"场次状态","结束原因","实际经过秒","自主浏览前台可见秒",
        "独立物种详情访问数","详情访问次数","详情累计可见秒","平均单次详情可见秒","详情时间占比（0至1）",
        "操作记录数","数据核查"], summaries)
    write_csv(output/"02-操作时间线.csv", [*base,"序号","相对时间（分:秒.毫秒）","动作","物种编号","鸟名",
        "入口","操作说明","事件代码","原始事件内容"], history)
    write_csv(output/"03-物种详情访问.csv", [*base,"本场第几次详情","物种编号","鸟名","入口","本物种第几次访问",
        "打开时刻秒","结束时刻秒","已记录前台可见秒","结束方式","场次数据核查"], detail_rows)
    if with_identities:
        with closing(reader(directory/"identities.sqlite3")) as conn:
            people = conn.execute("SELECT participant_id,name,student_number FROM identities ORDER BY registered_at_ms")
            write_csv(output/"04-身份对照表-私有.csv", ["参与者编号","姓名","学号"], people)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=default_data_dir())
    parser.add_argument("--with-identities", action="store_true")
    parser.add_argument("--open-folder", action="store_true")
    args = parser.parse_args()
    folder = args.data_dir / "导出" / datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    if not (args.data_dir / "research.sqlite3").is_file():
        parser.exit(1, "尚无实验数据库。请先启动 B 组预测试。\n")
    export(args.data_dir, folder, args.with_identities)
    print(folder)
    if args.open_folder:
        os.startfile(folder)
