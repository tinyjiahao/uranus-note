export function localErrorMessage(code:string) {
  const messages:Record<string,string>={
    LOCAL_STAGING_CHANGED:"暂存范围已经变化，请重新核对后删除。",
    LOCAL_SCHEMA_UNSUPPORTED:"本机内容格式较新，请使用兼容版本读取；现有数据已保留。",
    LOCAL_QUEUE_LOCKED:"编辑已暂停，未提交修改仍保留，可重新验证或导出。",
    LOCAL_SESSION_UNVERIFIED:"身份暂未重新确认；已打开内容可保存至已知会话到期，请恢复网络后重试。",
    NOTE_IN_TRASH:"请先恢复回收站中的笔记，再恢复本机修改。",
    LOCAL_NOTE_BUSY:"另一个标签页正在编辑此笔记。可等待其释放，或显式接管。",
    LOCAL_LEASE_LOST:"编辑权已失效，未提交修改已保留，请重新接管。",
    LOCAL_IDENTITY_LOCKED:"账号已锁定，请重新验证原账号后恢复。",
    LOCAL_CONTENT_MISSING:"此浏览器没有该笔记的本机内容",
    LOCAL_DELETE_BARRIER:"此笔记正在等待删除确认；内容已保留，可从本机数据导出。",
    LOCAL_SNAPSHOT_LOCKED:"完整导出期间暂停写入，结束后可继续。",
    LOCAL_SNAPSHOT_WRITERS_ACTIVE:"请先让其他标签页保存并释放编辑权，再开始完整导出。",
    LOCAL_SNAPSHOT_LOST:"快照锁已失效，本次备份已停止，未生成完整标记。",
    LOCAL_REVISION_CONFLICT:"本机正文版本已变化，未覆盖其他修改。",
    LOCAL_HISTORY_FAILED:"正文已保存，但历史快照保存失败。请备份后重试。",
    LOCAL_ATTACHMENT_MISSING:"本机附件不存在或尚未准备完成。",
    LOCAL_ATTACHMENT_INVALID:"附件类型、大小或内容不符合要求。",
    LOCAL_DATABASE_BLOCKED:"本机库需要更新。请保留未保存内容后关闭其他标签页重试。",
    LOCAL_DATABASE_UPGRADE:"本机库需要更新。请保留未保存内容后关闭其他标签页重试。",
    ARCHIVE_MISSING_FILE:"归档不完整，请补齐清单和全部分卷后重试。",
    LOCAL_DELETE_CONFIRMATION_REQUIRED:"删除范围仍待确认，已保留本机内容。请在本机数据面板核对。",
    QuotaExceededError:"本机保存空间不足；修改仍保留在内存，请重试或紧急导出。",
  };
  return messages[code] ?? (code.startsWith("ARCHIVE_")?"归档校验失败，未创建笔记。请检查文件是否完整且属于同一备份。":code);
}
