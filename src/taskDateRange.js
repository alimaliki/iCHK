function toLocalDateInputValue(value) {
  const date = value?.toDate
    ? value.toDate()
    : value instanceof Date
      ? value
      : value
        ? new Date(value)
        : null;
  if (!date || Number.isNaN(date.getTime())) return "";
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

export function filterTasksByClosedDateRange(tasks, fromDate = "", toDate = "") {
  if (!fromDate && !toDate) return tasks;
  return tasks.filter((task) => {
    const closedDate = toLocalDateInputValue(task.closedAt);
    return Boolean(closedDate)
      && (!fromDate || closedDate >= fromDate)
      && (!toDate || closedDate <= toDate);
  });
}
