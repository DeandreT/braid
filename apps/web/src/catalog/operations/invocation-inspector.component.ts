import { DatePipe } from "@angular/common";
import {
  Component,
  ElementRef,
  computed,
  input,
  linkedSignal,
  viewChild,
  viewChildren,
} from "@angular/core";
import type { OperationsPage } from "./operations-api";

@Component({
  selector: "braid-invocation-inspector",
  imports: [DatePipe],
  templateUrl: "./invocation-inspector.component.html",
  styleUrl: "./invocation-inspector.component.css",
})
export class InvocationInspectorComponent {
  readonly items = input.required<OperationsPage["items"]>();
  readonly rows = computed(() =>
    this.items().filter((item) => item.kind === "invocation"),
  );
  readonly selected = linkedSignal(() => this.rows()[0]);
  private readonly heading =
    viewChild.required<ElementRef<HTMLElement>>("heading");
  private readonly buttons = viewChildren<ElementRef<HTMLButtonElement>>("row");

  select(index: number): void {
    this.selected.set(this.rows()[index]);
    this.heading().nativeElement.focus();
  }

  returnToList(): void {
    const item = this.selected();
    if (item) this.buttons()[this.rows().indexOf(item)]?.nativeElement.focus();
  }

  label(code: string): string {
    const words = code.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ");
    return words.charAt(0).toUpperCase() + words.slice(1).toLowerCase();
  }
}
