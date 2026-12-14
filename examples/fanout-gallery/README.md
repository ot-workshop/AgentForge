# 并行画展厅（`examples/fanout-gallery/`）

一个节点并行做多件同款事（节点级 `fanout`，一个 job 5 个实例）：按参数里的 5 个主题，各自写一张单文件页面（内嵌 SVG），最多 2 个实例同时跑，最后把 5 张页面一起归档。跑法 `forge run --flow examples/fanout-gallery/flows/fanout-gallery.yaml`。
