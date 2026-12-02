import { Module } from "@nestjs/common";
import { OrdersController } from "./orders.controller";
import { ProductsController } from "./products.controller";
import { HealthController } from "./health.controller";
import { ProxyService } from "./proxy.service";
import { PrometheusModule } from "@willsoto/nestjs-prometheus";

@Module({
  imports: [PrometheusModule.register({ path: "/api/metrics" })],
  controllers: [ProductsController, OrdersController, HealthController],
  providers: [ProxyService],
})
export class AppModule {}
