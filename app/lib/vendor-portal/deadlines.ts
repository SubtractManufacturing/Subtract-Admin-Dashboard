// Both inputs are YYYY-MM-DD dates in the business calendar.
export function deadlineLabel(due: string, today: string) {
  const days = (Date.parse(due) - Date.parse(today)) / 86_400_000;
  if (days < 0) return "Overdue";
  if (days === 0) return "Due today";
  if (days === 1) return "Due tomorrow";
  if (days <= 3) return "Due in " + days + " days";
}
