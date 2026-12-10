export const en = {
  'repository.select': 'Select repository',
  'repository.linkUnknown': 'The link names repository {id}, which is not registered. Select a repository.',

  'repo.accessMode.read_only': 'read only',
  'repo.accessMode.read_write': 'read write',


  'repositories.noRemote': 'no GitHub remote',
  'repositories.remote.loading': 'Reading the remote',
  'repositories.remote.unavailable': 'Remote unavailable',
  'repositories.remote.notCollected': 'Remote not collected yet',
  'repositories.stale': 'Stale registrations: {count}',
  'repositories.staleBody': 'Their paths no longer exist. Preview what would be removed:',
  'repositories.staleApply': 'Applying removes those rows without a backup:',
  'repositories.staleReason': 'Their paths no longer exist; the registry still records them.',
  'repositories.staleOpen': 'Clean up',
  'repositories.staleClose': 'Hide',
  'repositories.loading': 'Reading the registry',
  'repositories.failed.title': 'The repository registry cannot be read',
  'repositories.failed.body': 'Check that the operator service runs, then refresh.',
  'source.kind.git': 'Git',
  'source.kind.github': 'GitHub',
  'source.kind.runtime': 'Agents',
} as const;

export const zh: Readonly<Record<keyof typeof en, string>> = {
  'repository.select': '选择仓库',
  'repository.linkUnknown': '链接里的仓库 {id} 没有登记。请选择一个仓库。',

  'repo.accessMode.read_only': '只读',
  'repo.accessMode.read_write': '读写',


  'repositories.noRemote': '没有 GitHub remote',
  'repositories.remote.loading': '正在读取 remote',
  'repositories.remote.unavailable': 'remote 不可用',
  'repositories.remote.notCollected': 'remote 尚未采集',
  'repositories.stale': '{count} 条失效登记',
  'repositories.staleBody': '这些路径已经不存在。先预览会删掉什么：',
  'repositories.staleApply': '执行后会直接删除这些行，不留备份：',
  'repositories.staleReason': '这些路径已经不存在，registry 还记着它们',
  'repositories.staleOpen': '清理',
  'repositories.staleClose': '收起',
  'repositories.loading': '正在读取 registry',
  'repositories.failed.title': '读不到仓库 registry',
  'repositories.failed.body': '确认 operator 服务在运行，然后刷新。',
  'source.kind.git': 'Git',
  'source.kind.github': 'GitHub',
  'source.kind.runtime': 'Agent',
};
