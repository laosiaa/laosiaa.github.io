#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""GitHub Actions 版「朋友圈」数据抓取：只写 fcircle/data.json，不碰 hexo。

数据源（读取仓库里 fcircle/friends.json，随本地部署同步）：
  - local 好友 -> 读 fcircle/own_posts.json（本站文章快照，本地构建时生成）
  - api   好友 -> 抓 Rin 风格 /api/feed
  - feed  好友 -> 抓 RSS 2.0 / Atom

输出 fcircle/data.json，结构与本地 tools/fcircle_gen.py 完全一致：
  { "statistical_data": {friends_num, active_num, article_num, last_update_time},
    "article_data": [ {title, created, link, author, avatar, site}, ... ] }

用法：python refresh_fcircle.py --out fcircle
任何一路失败都不影响其他路；一个站都抓不到时不覆盖已有文件（宁可留旧数据）。
"""
import argparse
import json
import os
import sys
import datetime
import xml.etree.ElementTree as ET

import requests

UA = {"User-Agent": "Mozilla/5.0 (compatible; LaosiaFcircle/1.0)"}
PER_SITE = 6
OWN_LIMIT = 8          # 本站文章最多取 8 篇，避免刷屏
TOP_LIMIT = 40

FALLBACK_FRIENDS = [
    {"name": "Laosia 博客", "link": "https://blog.521251.xyz",
     "avatar": "https://blog.521251.xyz/img/favicon.ico", "local": True},
    {"name": "Laosia 动态", "link": "https://blogs.521251.xyz",
     "avatar": "https://img.521251.xyz/file/头像/1794542775615_head_03.jpg",
     "api": "https://blogs.521251.xyz/api/feed"},
]


def log(*a):
    print(*a, flush=True)


def load_friends(out):
    path = os.path.join(out, "friends.json")
    if os.path.exists(path):
        try:
            friends = json.load(open(path, encoding="utf-8")).get("friends", [])
            if friends:
                return friends
        except Exception as e:
            log(f"  ! friends.json 解析失败，退回内置列表: {e}")
    return FALLBACK_FRIENDS


def load_own(out):
    path = os.path.join(out, "own_posts.json")
    if os.path.exists(path):
        try:
            return json.load(open(path, encoding="utf-8"))
        except Exception as e:
            log(f"  ! own_posts.json 解析失败: {e}")
    return []


def rin_posts(api, n=PER_SITE):
    r = requests.get(api, params={"page": 1, "limit": n}, headers=UA, timeout=30)
    r.raise_for_status()
    items = (r.json().get("data") or [])
    out = []
    for it in items:
        out.append({"title": it.get("title", ""),
                    "created": (it.get("createdAt") or "")[:10],
                    "link": f"https://blogs.521251.xyz/feed/{it['id']}"})
    return out


def rss_posts(feed, n=PER_SITE):
    r = requests.get(feed, headers=UA, timeout=25)
    r.raise_for_status()
    root = ET.fromstring(r.content)
    ns = {"a": "http://www.w3.org/2005/Atom"}
    out = []
    if root.tag.endswith("feed"):                       # Atom
        for e in root.findall("a:entry", ns)[:n]:
            lnk = e.find("a:link", ns)
            out.append({"title": (e.findtext("a:title", default="", namespaces=ns) or "").strip(),
                        "created": (e.findtext("a:updated", default="", namespaces=ns) or "")[:10],
                        "link": lnk.get("href") if lnk is not None else ""})
    else:                                                # RSS 2.0
        for e in root.iter("item"):
            if len(out) >= n:
                break
            out.append({"title": (e.findtext("title") or "").strip(),
                        "created": (e.findtext("pubDate") or "")[:16],
                        "link": e.findtext("link") or ""})
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="fcircle", help="输出目录（仓库里的 fcircle/）")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)

    friends = load_friends(a.out)
    own = load_own(a.out)
    local_names = [f["name"] for f in friends if f.get("local")]

    arts, active = [], 0
    for f in friends:
        name, avatar = f.get("name", "?"), f.get("avatar", "")
        got = []
        try:
            if f.get("local"):
                got = [dict(x) for x in own]            # 本站文章快照
            elif f.get("api"):
                got = rin_posts(f["api"])
            elif f.get("feed"):
                got = rss_posts(f["feed"])
        except Exception as e:
            log(f"  !! {name} 抓取失败: {type(e).__name__}: {e}")
            continue
        if got:
            active += 1
        for x in got[:PER_SITE]:
            x.update({"author": name, "avatar": avatar, "site": f.get("link", "")})
            arts.append(x)
        log(f"  {name}: {len(got)} 篇")

    if not arts:
        log("! 一个源都没抓到，保留旧文件")
        return 1

    # 本站文章最多 8 篇置顶，其余按时间排
    own_arts = [x for x in arts if x.get("author") in local_names][:OWN_LIMIT]
    rest = [x for x in arts if x not in own_arts]
    merged = own_arts + rest

    # 去重：同名同一天视为同一篇（Rin 会镜像 Hexo 的文章）
    seen, dedup = set(), []
    for x in merged:
        key = (x.get("title", "").strip(), x.get("created", "")[:10])
        if key in seen:
            continue
        seen.add(key)
        dedup.append(x)
    dedup = sorted(dedup, key=lambda x: x.get("created", ""), reverse=True)[:TOP_LIMIT]

    payload = {
        "statistical_data": {
            "friends_num": len(friends),
            "active_num": active,
            "article_num": len(dedup),
            "last_update_time": (datetime.datetime.now(datetime.timezone.utc)
                                 + datetime.timedelta(hours=8)).strftime("%Y-%m-%d %H:%M"),
        },
        "article_data": dedup,
    }
    tmp = os.path.join(a.out, "data.json.tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=1)
    os.replace(tmp, os.path.join(a.out, "data.json"))
    log(f"写出 fcircle/data.json：{len(dedup)} 篇 / {active} 个活跃站点")
    return 0


if __name__ == "__main__":
    sys.exit(main())
