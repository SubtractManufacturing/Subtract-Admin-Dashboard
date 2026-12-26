import { useState, useEffect } from "react";
import { useFetcher } from "@remix-run/react";
import type { NoteWithAuthor } from "~/lib/notes";
import { NoteComponent } from "./Note";
import Button from "./Button";
import { useFetcherResult } from "~/hooks/useFetcherResult";

interface NotesProps {
  entityType: string;
  entityId: string;
  initialNotes?: NoteWithAuthor[];
  currentUserId: string;
  currentUserName: string;
  showHeader?: boolean;
  onAddNoteClick?: () => void;
  isAddingNote?: boolean;
  externalControl?: boolean;
  readOnly?: boolean;
}

export function Notes({
  entityType,
  entityId,
  initialNotes = [],
  currentUserId,
  currentUserName,
  showHeader = true,
  onAddNoteClick,
  isAddingNote: externalIsAddingNote,
  externalControl = false,
  readOnly = false
}: NotesProps) {
  const [notes, setNotes] = useState<NoteWithAuthor[]>(initialNotes);
  const [internalIsAddingNote, setInternalIsAddingNote] = useState(false);

  const isAddingNote = externalControl ? externalIsAddingNote || false : internalIsAddingNote;
  const [newNoteContent, setNewNoteContent] = useState("");
  const [error, setError] = useState<string | null>(null);
  const fetcher = useFetcher<{ notes?: NoteWithAuthor[] }>();
  const createFetcher = useFetcher<{ error?: string }>();
  const isSaving = createFetcher.state !== "idle";

  // The page stays mounted when it moves to another order, quote or account.
  useEffect(() => {
    setNotes(initialNotes);
    setNewNoteContent("");
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only for another record, not on every refresh
  }, [entityType, entityId]);

  useEffect(() => {
    if (fetcher.data?.notes) {
      // Convert date strings back to Date objects for proper typing
      const notesWithDates = fetcher.data.notes.map(note => ({
        ...note,
        createdAt: new Date(note.createdAt),
        updatedAt: new Date(note.updatedAt)
      }));
      setNotes(notesWithDates);
    }
  }, [fetcher.data]);

  const loadNotes = () => {
    fetcher.submit(
      {
        intent: "getNotes",
        entityType,
        entityId,
      },
      { method: "post" }
    );
  };

  const handleAddNote = () => {
    if (!newNoteContent.trim() || isSaving) return;

    setError(null);
    createFetcher.submit(
      {
        intent: "createNote",
        entityType,
        entityId,
        content: newNoteContent,
        createdBy: currentUserId, // Store ID, not name
      },
      { method: "post" }
    );
  };

  const closeEditor = () => {
    if (externalControl && onAddNoteClick) {
      onAddNoteClick();
    } else {
      setInternalIsAddingNote(false);
    }
    setNewNoteContent("");
    setError(null);
  };

  useFetcherResult(createFetcher, (data) => {
    if (data.error) {
      setError(data.error);
      return;
    }
    closeEditor();
    loadNotes();
  });

  return (
    <div className="space-y-4">
      {showHeader && (
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Notes</h3>
          {!isAddingNote && (
            <Button
              size="sm"
              onClick={() => {
                if (externalControl && onAddNoteClick) {
                  onAddNoteClick();
                } else {
                  setInternalIsAddingNote(true);
                }
              }}
            >
              Add Note
            </Button>
          )}
        </div>
      )}

      {isAddingNote && (
        <div className="p-4 border border-gray-200 dark:border-gray-600 rounded-lg bg-gray-50 dark:bg-gray-700 space-y-2">
          <textarea
            value={newNoteContent}
            onChange={(e) => setNewNoteContent(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && newNoteContent.trim()) {
                e.preventDefault();
                handleAddNote();
              } else if (e.key === "Escape") {
                e.preventDefault();
                closeEditor();
              }
            }}
            placeholder="Enter your note..."
            className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 placeholder-gray-500 dark:placeholder-gray-400 focus:ring-2 focus:ring-blue-500 focus:border-transparent"
            rows={3}
            readOnly={isSaving}
          />
          {error && (
            <p role="alert" className="text-sm text-red-600 dark:text-red-400">
              {error}
            </p>
          )}
          <div className="flex gap-2">
            <Button 
              size="sm" 
              onClick={handleAddNote} 
              disabled={!newNoteContent.trim() || isSaving}
            >
              {isSaving ? "Saving..." : "Save Note"}
            </Button>
            <Button size="sm" variant="secondary" onClick={closeEditor}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      <div className="space-y-3">
        {notes.length > 0 ? (
          notes.map((note) => (
            <NoteComponent
              key={note.id}
              note={note}
              currentUserId={currentUserId}
              currentUserName={currentUserName}
              onUpdate={loadNotes}
              readOnly={readOnly}
            />
          ))
        ) : (
          <p className="text-gray-500 dark:text-gray-400 text-center py-4">
            No notes yet. Add one to get started.
          </p>
        )}
      </div>
    </div>
  );
}