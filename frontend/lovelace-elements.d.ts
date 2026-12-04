import "vue";

declare module "vue" {
  interface HTMLAttributes {
    slot?: string;
  }
}
