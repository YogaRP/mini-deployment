import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { Order } from "./order.entity";
import { HealthController } from "./health.controller";
import { OrdersController } from "./orders.controller";
import { OrdersService } from "./orders.service";
import { ProductsClient } from "./products.client";
import { PrometheusModule } from "@willsoto/nestjs-prometheus";

@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: "postgres",
      url:
        process.env.NODE_ENV === "test"
          ? process.env.TEST_DATABASE_URL
          : process.env.DATABASE_URL,
      entities: [Order],
      migrationsRun: false,
    }),
    TypeOrmModule.forFeature([Order]),
    PrometheusModule.register(),
  ],
  controllers: [OrdersController, HealthController],
  providers: [OrdersService, ProductsClient],
})
export class AppModule {}
