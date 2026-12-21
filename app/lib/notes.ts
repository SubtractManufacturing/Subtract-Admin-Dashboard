import { entityReference } from "./organizations/links.server";
import { eq, and, desc, inArray } from "drizzle-orm";
import { db } from "./db";
import { notes, users, type Note, type NewNote } from "./db/schema";
import { createEvent } from "./events";

export type NoteEventContext = {
  userId?: string;
  userEmail?: string;
};

export type NoteWithAuthor = Note & {
  authorName: string | null;
  authorEmail: string | null;
};

export async function getNotes(entityType: string, entityId: string): Promise<NoteWithAuthor[]> {
  entityId = await db.transaction(tx => entityReference(tx, entityType, entityId));
  const result = await db
    .select()
    .from(notes)
    .where(
      and(
        eq(notes.entityType, entityType),
        eq(notes.entityId, entityId),
        eq(notes.isArchived, false)
      )
    )
    .orderBy(desc(notes.createdAt));

  if (result.length === 0) {
    return [];
  }

  const userIds = [...new Set(result.map((note) => note.createdBy))];
  const noteAuthors = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
    })
    .from(users)
    .where(inArray(users.id, userIds));

  const authorMap = new Map(noteAuthors.map((author) => [author.id, author]));

  return result.map((note) => {
    const author = authorMap.get(note.createdBy);
    const isSystem = note.createdBy.toLowerCase() === "system";

    return {
      ...note,
      authorName: isSystem ? "System" : author?.name ?? null,
      authorEmail: isSystem ? null : author?.email ?? null,
    };
  });
}

export async function createNote(data: Omit<NewNote, "id" | "createdAt" | "updatedAt">, eventContext?: NoteEventContext): Promise<Note> {
  const [newNote] = await db.transaction(async tx => tx
    .insert(notes)
    .values({
      ...data,
      entityId: await entityReference(tx, data.entityType, data.entityId),
      updatedAt: new Date(),
    })
    .returning());

  // Log event
  await createEvent({
    entityType: data.entityType,
    entityId: data.entityId,
    eventType: "note_added",
    eventCategory: "communication",
    title: "Note Added",
    description: `Added note to ${data.entityType}`,
    metadata: {
      noteId: newNote.id,
      content: data.content.substring(0, 100), // First 100 chars
      createdBy: data.createdBy
    },
    userId: eventContext?.userId,
    userEmail: eventContext?.userEmail
  });

  return newNote;
}

export async function updateNote(id: string, content: string, eventContext?: NoteEventContext): Promise<Note> {
  const [updatedNote] = await db
    .update(notes)
    .set({
      content,
      updatedAt: new Date(),
    })
    .where(eq(notes.id, id))
    .returning();

  // Log event
  await createEvent({
    entityType: updatedNote.entityType,
    entityId: updatedNote.entityId,
    eventType: "note_updated",
    eventCategory: "communication",
    title: "Note Updated",
    description: `Updated note`,
    metadata: {
      noteId: id,
      content: content.substring(0, 100) // First 100 chars
    },
    userId: eventContext?.userId,
    userEmail: eventContext?.userEmail
  });

  return updatedNote;
}

export async function archiveNote(id: string, eventContext?: NoteEventContext): Promise<Note> {
  const [archivedNote] = await db
    .update(notes)
    .set({
      isArchived: true,
      updatedAt: new Date(),
    })
    .where(eq(notes.id, id))
    .returning();

  // Log event
  await createEvent({
    entityType: archivedNote.entityType,
    entityId: archivedNote.entityId,
    eventType: "note_archived",
    eventCategory: "communication",
    title: "Note Archived",
    description: `Archived note`,
    metadata: {
      noteId: id,
      createdBy: archivedNote.createdBy
    },
    userId: eventContext?.userId,
    userEmail: eventContext?.userEmail
  });

  return archivedNote;
}

export async function validateEntityExists(entityType: string, entityId: string): Promise<boolean> {
  const allowedTypes = ["order", "customer", "vendor", "quote", "part"];
  
  if (!allowedTypes.includes(entityType)) {
    return false;
  }
  
  try {
    let exists = false;
    
    switch (entityType) {
      case "order": {
        const { orders } = await import("./db/schema");
        const order = await db
          .select()
          .from(orders)
          .where(eq(orders.id, parseInt(entityId)))
          .limit(1);
        exists = order.length > 0;
        break;
      }
        
      case "customer":
      case "vendor": {
        const { accounts } = await import("./db/schema");
        const { isUuid } = await import("./organizations/types");
        if (!isUuid(entityId)) break;
        const account = await db
          .select({ id: accounts.id })
          .from(accounts)
          .where(and(eq(accounts.id, entityId), eq(accounts.type, entityType as "customer" | "vendor")))
          .limit(1);
        exists = account.length > 0;
        break;
      }
        
      case "quote": {
        const { quotes } = await import("./db/schema");
        const quote = await db
          .select()
          .from(quotes)
          .where(eq(quotes.id, parseInt(entityId)))
          .limit(1);
        exists = quote.length > 0;
        break;
      }
        
      case "part": {
        const { parts } = await import("./db/schema");
        const part = await db
          .select()
          .from(parts)
          .where(eq(parts.id, entityId))
          .limit(1);
        exists = part.length > 0;
        break;
      }
    }
    
    return exists;
  } catch {
    return false;
  }
}
