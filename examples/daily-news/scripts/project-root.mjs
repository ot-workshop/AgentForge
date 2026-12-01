// 这个样例的脚本都在同一个项目根下找文件：优先 FORGE_ROOT（`forge run` 的项目根），
// 否则从脚本自己的节点目录（.forge/runs/<run>/node/<stage>@<n>）往上五级。
import path from 'node:path';

export function projectRoot() {
  return process.env.FORGE_ROOT
    ? path.resolve(process.env.FORGE_ROOT)
    : path.resolve(process.env.FORGE_NODE_DIR ?? process.cwd(), '..', '..', '..', '..', '..');
}
