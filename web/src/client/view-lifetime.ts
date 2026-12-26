interface ViewTicket {
  readonly identity: string;
  readonly access: object;
  readonly generation: number;
}

/** Correlates view work, never cancels an accepted command. */
export class ViewLifetime {
  private generation = 0;
  private selected?: ViewTicket;

  // Rendering the next view must not retire the one still on screen.
  ticket(identity: string, access: object): ViewTicket {
    return this.selected?.identity === identity &&
      this.selected.access === access
      ? this.selected
      : { identity, access, generation: this.generation };
  }

  commit(ticket: ViewTicket): void {
    if (ticket.generation !== this.generation) return;
    this.selected = ticket;
    this.generation++;
  }

  depart(): void {
    this.selected = undefined;
    this.generation++;
  }

  current(ticket: ViewTicket): boolean {
    // Children also query eligibility during render. A proposal is valid for
    // that render only until a commit or synchronous departure supersedes it.
    return ticket === this.selected || ticket.generation === this.generation;
  }
}
