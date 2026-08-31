/**
 * 这些共享目录会被 CodePac 或构建脚本在项目内持续更新。项目链接和共享内容刷新
 * 必须保留项目副本，不能重新指向 Store，也不能用新下载内容覆盖现有项目数据。
 */
export const PROJECT_MUTABLE_SHARED_DIRECTORIES = new Set(['.cache']);

