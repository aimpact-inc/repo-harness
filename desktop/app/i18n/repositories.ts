export const en = {
  'repository.select': 'Select repository',

  'repositories.stale': 'Stale registrations: {count}',
  'repositories.unreachable.title': 'The registered repositories cannot be read now',
  'repositories.unreachable.body': 'Connect the disk that holds them. This page then opens by itself.',
  'repositories.staleBody': 'Their paths no longer exist. Preview what would be removed:',
  'repositories.staleApply': 'Applying removes those rows without a backup:',
  'repositories.staleReason': 'Their paths no longer exist, but they are still registered.',
  'repositories.failed.body': 'Check that the local service runs, then refresh.',
  'newProject.open': 'New project',
  'newProject.title': 'New project',
  'newProject.body': 'Run the command in the folder that will hold the project.',
  'newProject.name': 'Name',
  'newProject.nameInvalid': 'Use lowercase letters, digits, dots, dashes and underscores. Start with a letter or digit.',
  'newProject.plan': 'Stack plan',
  'newProject.structureOnly': 'Structure only. The stack is not installed.',
} as const;

export const zh: Readonly<Record<keyof typeof en, string>> = {
  'repository.select': '选择仓库',

  'repositories.stale': '{count} 条失效登记',
  'repositories.unreachable.title': '登记过的仓库现在读不到',
  'repositories.unreachable.body': '接上它们所在的磁盘，这一页会自己打开。',
  'repositories.staleBody': '这些路径已经不存在。先预览会删掉什么：',
  'repositories.staleApply': '执行后会直接删除这些行，不留备份：',
  'repositories.staleReason': '这些路径已经不存在，但还登记着',
  'repositories.failed.body': '确认本机服务在运行，然后刷新。',
  'newProject.open': '新建项目',
  'newProject.title': '新建项目',
  'newProject.body': '在要放项目的文件夹里运行这条命令。',
  'newProject.name': '名称',
  'newProject.nameInvalid': '只能用小写字母、数字、点、短横线和下划线，并以字母或数字开头。',
  'newProject.plan': '技术栈方案',
  'newProject.structureOnly': '只建骨架，不安装技术栈。',
};
